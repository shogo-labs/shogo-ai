// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The `custom` stack's static-build preview: what it runs, and a real build
 * through PreviewManager (initial build, rebuild on edit, base path).
 *
 *   bun test packages/agent-runtime/src/__tests__/static-build.test.ts
 */

import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import {
  readStaticBuildConfig,
  isReservedRuntimePath,
  matchServerRoute,
  parseServerConfig,
  resolveStaticBuildPlan,
  runStaticBuild,
  touchesStaticServerSource,
} from '../static-build'
import { PreviewManager, publishedBootPlan } from '../preview-manager'
import { _resetUnixNodeCache } from '@shogo/shared-runtime'

const dirs: string[] = []
function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'shogo-static-build-'))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, '..'), { recursive: true })
    writeFileSync(join(dir, rel), content)
  }
  return dir
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/** A build script that renders src/page.txt and the base path into dist/index.html. */
const BUILD_SCRIPT = [
  "const fs = require('fs')",
  "const out = process.argv[2] || 'dist'",
  'fs.mkdirSync(out, { recursive: true })',
  "fs.writeFileSync(out + '/index.html', '<p>' + fs.readFileSync('src/page.txt', 'utf8').trim() + '|' + process.env.SHOGO_BASE_PATH + '</p>')",
].join('\n')

describe('resolveStaticBuildPlan', () => {
  test('uses shogo.preview.json first, then the build script, else explains what is missing', () => {
    const configured = project({ 'shogo.preview.json': '{"build":"make site","outDir":"_site"}', 'package.json': '{"scripts":{"build":"x"}}' })
    expect(resolveStaticBuildPlan(configured, { stagingDir: 'dist.staging' })).toMatchObject({ kind: 'command', command: 'make site', outDir: '_site' })

    const scripted = project({ 'package.json': '{"scripts":{"build":"x"}}' })
    expect(resolveStaticBuildPlan(scripted, { stagingDir: 'dist.staging' })).toMatchObject({ kind: 'command', label: 'bun run build', outDir: 'dist' })

    const bare = project({ 'package.json': '{}' })
    expect((resolveStaticBuildPlan(bare, { stagingDir: 'dist.staging' }) as any).error).toContain('build')
  })

  test('builds Astro with its CLI straight into staging, with the base path', () => {
    const dir = project({ 'package.json': '{"dependencies":{"astro":"^6"}}', 'node_modules/.bin/astro': '#!/bin/sh\n' })
    const plan = resolveStaticBuildPlan(dir, { stagingDir: 'dist.staging', basePath: '/p/abc/' }) as any
    expect(plan.kind).toBe('astro')
    expect(plan.args.slice(-5)).toEqual(['build', '--outDir', 'dist.staging', '--base', '/p/abc/'])
  })

  test('rejects malformed config and output folders outside the project', () => {
    expect((readStaticBuildConfig(project({ 'shogo.preview.json': '{nope' })) as any).error).toContain('not valid JSON')
    expect((readStaticBuildConfig(project({ 'shogo.preview.json': '{"outDir":"../etc"}' })) as any).error).toContain('outDir')
    expect((readStaticBuildConfig(project({ 'shogo.preview.json': '{"outDir":"/tmp"}' })) as any).error).toContain('outDir')
  })
})

describe('runStaticBuild', () => {
  test('stages a command build from its output folder and passes the base path', async () => {
    const dir = project({
      'build.cjs': BUILD_SCRIPT,
      'src/page.txt': 'hello',
      'shogo.preview.json': '{"build":"bun build.cjs _site","outDir":"_site"}',
    })
    const plan = resolveStaticBuildPlan(dir, { stagingDir: 'dist.staging', basePath: '/p/x/' })
    const result = await runStaticBuild(dir, plan as any, { stagingDir: 'dist.staging', basePath: '/p/x/' })
    expect(result).toEqual({ ok: true })
    expect(readFileSync(join(dir, 'dist.staging/index.html'), 'utf8')).toBe('<p>hello|/p/x/</p>')
  })

  test('reports a failing build with its output, and a build that produced no page', async () => {
    const failing = project({ 'shogo.preview.json': '{"build":"echo broken >&2; exit 3"}' })
    const failed = await runStaticBuild(failing, resolveStaticBuildPlan(failing, { stagingDir: 's' }) as any, { stagingDir: 's' })
    expect(failed.ok).toBe(false)
    expect((failed as any).error).toContain('code 3')
    expect((failed as any).error).toContain('broken')

    const empty = project({ 'shogo.preview.json': '{"build":"true"}' })
    const nothing = await runStaticBuild(empty, resolveStaticBuildPlan(empty, { stagingDir: 's' }) as any, { stagingDir: 's' })
    expect((nothing as any).error).toContain('dist/index.html')
  })

  // SHO-657: the Astro CLI used to run through whatever `node` the user has on
  // PATH, so Russell's Mac (node 22.23.3) died with "Node.js v22.23.3 is not
  // supported by Astro!". The plan must route through the bundled bun instead.
  test('builds Astro through the bundled bun when the system node is too old', async () => {
    const dir = project({
      'package.json': JSON.stringify({ dependencies: { astro: '^7' } }),
      'node_modules/astro/package.json': JSON.stringify({ name: 'astro', engines: { node: '>=22.23.4' } }),
      'node_modules/astro/bin/astro.mjs': [
        "const fs = require('fs')",
        'const args = process.argv.slice(2)',
        "const out = args[args.indexOf('--outDir') + 1] || 'dist'",
        'fs.mkdirSync(out, { recursive: true })',
        "fs.writeFileSync(out + '/index.html', '<p>astro|' + process.env.SHOGO_BASE_PATH + '</p>')",
      ].join('\n'),
      'fake-node/node': '#!/bin/sh\nif [ "$1" = "-v" ]; then echo v22.23.3; exit 0; fi\nexit 0\n',
    })
    chmodSync(join(dir, 'fake-node/node'), 0o755)
    mkdirSync(join(dir, 'node_modules/.bin'), { recursive: true })
    symlinkSync('../astro/bin/astro.mjs', join(dir, 'node_modules/.bin/astro'))

    const prevPath = process.env.PATH
    const prevBunPath = process.env.SHOGO_BUN_PATH
    process.env.PATH = join(dir, 'fake-node')
    process.env.SHOGO_BUN_PATH = process.execPath
    _resetUnixNodeCache()
    try {
      const plan = resolveStaticBuildPlan(dir, { stagingDir: 'dist.staging', basePath: '/p/x/' }) as any
      expect(plan.kind).toBe('astro')
      expect(plan.cmd).toBe(process.execPath)
      expect(plan.args[0]).toBe(join(dir, 'node_modules/astro/bin/astro.mjs'))

      const result = await runStaticBuild(dir, plan, { stagingDir: 'dist.staging', basePath: '/p/x/' })
      expect(result).toEqual({ ok: true })
      expect(readFileSync(join(dir, 'dist.staging/index.html'), 'utf8')).toBe('<p>astro|/p/x/</p>')
    } finally {
      process.env.PATH = prevPath
      if (prevBunPath === undefined) delete process.env.SHOGO_BUN_PATH
      else process.env.SHOGO_BUN_PATH = prevBunPath
      _resetUnixNodeCache()
    }
  })
})

async function waitFor(check: () => boolean, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 100))
  }
}

describe('PreviewManager with the custom stack', () => {
  test('builds into dist/, rebuilds when a source file changes, and serves under the base path', async () => {
    const dir = project({
      '.tech-stack': 'custom',
      'build.cjs': BUILD_SCRIPT,
      'src/page.txt': 'first',
      'shogo.preview.json': '{"build":"bun build.cjs"}',
    })
    let builds = 0
    const pm = new PreviewManager({
      workspaceDir: dir,
      runtimePort: 0,
      basePath: '/p/proj-1/',
      onBuildComplete: () => void builds++,
    })
    try {
      const started = await pm.start()
      expect(started.mode).toBe('static-build (background)')
      const page = () => (existsSync(join(dir, 'dist/index.html')) ? readFileSync(join(dir, 'dist/index.html'), 'utf8') : '')
      await waitFor(() => page() === '<p>first|/p/proj-1/</p>')
      await waitFor(() => pm.getStatus().phase === 'ready')

      writeFileSync(join(dir, 'src/page.txt'), 'second')
      await waitFor(() => page() === '<p>second|/p/proj-1/</p>')
      await waitFor(() => builds >= 2, 5_000)
      expect(existsSync(join(dir, 'dist.staging'))).toBe(false)
    } finally {
      pm.stop()
    }
  }, 60_000)

  test('a rewrite with identical content does not claim the output changed, and bookkeeping writes do not rebuild', async () => {
    const dir = project({
      '.tech-stack': 'custom',
      'build.cjs': BUILD_SCRIPT,
      'src/page.txt': 'first',
      'shogo.preview.json': '{"build":"bun build.cjs"}',
    })
    let builds = 0
    const changes: (boolean | undefined)[] = []
    const pm = new PreviewManager({
      workspaceDir: dir,
      runtimePort: 0,
      basePath: '/p/proj-1/',
      onBuildComplete: (info) => {
        builds++
        changes.push(info?.outputChanged)
      },
    })
    try {
      await pm.start()
      await waitFor(() => builds >= 1)
      // The first build for a workspace announces itself.
      expect(changes[0]).toBe(true)

      // A watched file rewritten with the same bytes: the build re-runs and
      // reproduces the page it was already serving, so the canvas must not
      // raise the "Update available · Refresh" toast over the user.
      writeFileSync(join(dir, 'src/page.txt'), 'first')
      await waitFor(() => builds >= 2, 10_000)
      expect(changes[1]).toBe(false)

      // What an idle agent writes. None of it is static-build input, so it
      // must not even trigger a rebuild.
      writeFileSync(join(dir, 'MEMORY.md'), '# Memory\n\n- a note\n')
      mkdirSync(join(dir, 'memory'), { recursive: true })
      writeFileSync(join(dir, 'memory/2026-10-25.md'), '## a day\n')
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      expect(builds).toBe(2)
    } finally {
      pm.stop()
    }
  }, 60_000)

  test('a write to the app\u2019s own dev database neither rebuilds nor toasts', async () => {
    // Using the app (not editing it) churns prisma/dev.db-wal continuously. It
    // is not static-build input: hashing it meant every DB write armed the
    // "Update available · Refresh" toast and scheduled a full Remotion rebuild.
    const dir = project({
      '.tech-stack': 'custom',
      'build.cjs': BUILD_SCRIPT,
      'src/page.txt': 'first',
      'prisma/schema.prisma': 'datasource db {\n  provider = "sqlite"\n}\n',
      'shogo.preview.json': '{"build":"bun build.cjs"}',
    })
    let builds = 0
    const changes: (boolean | undefined)[] = []
    const pm = new PreviewManager({
      workspaceDir: dir,
      runtimePort: 0,
      basePath: '/p/proj-1/',
      onBuildComplete: (info) => {
        builds++
        changes.push(info?.outputChanged)
      },
    })
    try {
      await pm.start()
      await waitFor(() => builds >= 1)
      expect(changes[0]).toBe(true)

      writeFileSync(join(dir, 'prisma/dev.db-wal'), 'a frame written by the running app\n')
      writeFileSync(join(dir, 'prisma/dev.db-shm'), 'shm\n')
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      expect(builds).toBe(1)

      // A real edit still builds and still reports a change.
      writeFileSync(join(dir, 'src/page.txt'), 'second')
      await waitFor(() => builds >= 2, 10_000)
      expect(changes[1]).toBe(true)
    } finally {
      pm.stop()
    }
  }, 60_000)

  test('the video-editor stack previews through the same static build', async () => {
    // The Remotion starter declares devServer: static-build — the canvas is a
    // Vite build of the Player shell, so the preview pipeline is the static one
    // and no Hono/Prisma sidecar is ever spawned.
    const dir = project({
      '.tech-stack': 'video-editor',
      'build.cjs': BUILD_SCRIPT,
      'src/page.txt': 'first',
      'package.json': '{"scripts":{"build":"bun build.cjs"}}',
    })
    let builds = 0
    const pm = new PreviewManager({
      workspaceDir: dir,
      runtimePort: 0,
      basePath: '/p/video-1/',
      onBuildComplete: () => void builds++,
    })
    try {
      expect((pm as any).resolveDevServer()).toBe('static-build')
      const started = await pm.start()
      expect(started.mode).toBe('static-build (background)')
      const page = () => (existsSync(join(dir, 'dist/index.html')) ? readFileSync(join(dir, 'dist/index.html'), 'utf8') : '')
      await waitFor(() => page() === '<p>first|/p/video-1/</p>')
      expect((pm as any).hasApiServer).toBe(false)
      expect(builds).toBe(1)

      // One source edit → one rebuild (the watcher debounces the file event).
      writeFileSync(join(dir, 'src/page.txt'), 'second')
      await waitFor(() => page() === '<p>second|/p/video-1/</p>')
      expect(builds).toBe(2)
    } finally {
      pm.stop()
    }
  }, 60_000)

  test('a broken build marks the preview failed, and fixing it recovers', async () => {
    const dir = project({
      '.tech-stack': 'custom',
      'build.cjs': BUILD_SCRIPT,
      'src/page.txt': 'ok',
      'shogo.preview.json': '{"build":"bun build.cjs"}',
    })
    writeFileSync(join(dir, 'shogo.preview.json'), '{"build":"exit 1"}')
    const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 0 })
    try {
      await pm.start()
      await waitFor(() => pm.getStatus().phase === 'failed')
      writeFileSync(join(dir, 'shogo.preview.json'), '{"build":"bun build.cjs"}')
      await waitFor(() => pm.getStatus().phase === 'ready')
      expect(readFileSync(join(dir, 'dist/index.html'), 'utf8')).toBe('<p>ok|/</p>')
    } finally {
      pm.stop()
    }
  }, 60_000)

  test('an empty project builds once imported sources arrive, installing their dependencies', async () => {
    const dir = project({ '.tech-stack': 'custom' })
    const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 0, basePath: '/p/proj-1/' })
    try {
      await pm.start()
      await waitFor(() => pm.getStatus().phase === 'failed')

      mkdirSync(join(dir, 'lib'), { recursive: true })
      writeFileSync(join(dir, 'lib/package.json'), '{"name":"page-lib","version":"1.0.0","main":"index.js"}')
      writeFileSync(join(dir, 'lib/index.js'), "module.exports = 'from-dep'")
      writeFileSync(
        join(dir, 'build.cjs'),
        "const fs = require('fs'); fs.mkdirSync('dist', { recursive: true }); fs.writeFileSync('dist/index.html', require('page-lib'))",
      )
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ name: 'imported', dependencies: { 'page-lib': 'file:./lib' }, scripts: { build: 'node build.cjs' } }),
      )

      await waitFor(() => pm.getStatus().phase === 'ready', 90_000)
      expect(readFileSync(join(dir, 'dist/index.html'), 'utf8')).toBe('from-dep')
      expect(existsSync(join(dir, 'node_modules/page-lib'))).toBe(true)
    } finally {
      pm.stop()
    }
  }, 120_000)

  test('publish builds at the root path without touching the live preview', async () => {
    const dir = project({
      '.tech-stack': 'custom',
      'build.cjs': BUILD_SCRIPT,
      'src/page.txt': 'pub',
      'shogo.preview.json': '{"build":"bun build.cjs"}',
    })
    const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 0, basePath: '/p/proj-1/' })
    expect(await pm.buildForPublish()).toEqual({ ok: true })
    expect(readFileSync(join(dir, 'dist.publish.staging/index.html'), 'utf8')).toBe('<p>pub|/</p>')
  })
})

/**
 * SHO-696 §A — the optional `server` block: the project's OWN server beside its
 * static build, and the ONE matcher for the paths that reach it (the published
 * edge Worker mirrors it in `publish-hosting-oci/main.tf`).
 */
describe('shogo.preview.json server block', () => {
  test('parses a command and its routes, and reports a bad block by name', () => {
    const ok = readStaticBuildConfig(
      project({
        'shogo.preview.json': JSON.stringify({
          build: 'astro build',
          outDir: 'dist',
          server: { command: 'bun server/serve.ts', routes: ['/api/*', '/signin', '/share/*'] },
        }),
      }),
    )
    expect(ok).toMatchObject({
      build: 'astro build',
      outDir: 'dist',
      server: { command: 'bun server/serve.ts', routes: ['/api/*', '/signin', '/share/*'] },
    })

    const noServer = readStaticBuildConfig(project({ 'shogo.preview.json': '{"build":"astro build"}' }))
    expect(noServer).toEqual({ build: 'astro build', outDir: undefined })
  })

  test('rejects an empty command, a relative route and any glob but a trailing /*', () => {
    const bad = (server: unknown) => (parseServerConfig(server) as { error?: string }).error ?? ''
    expect(bad({ command: '', routes: ['/signin'] })).toContain('server".command')
    expect(bad({ command: 'bun x' })).toContain('server".routes')
    expect(bad({ command: 'bun x', routes: [] })).toContain('server".routes')
    expect(bad({ command: 'bun x', routes: ['signin'] })).toContain('not a path')
    expect(bad({ command: 'bun x', routes: ['/share/**'] })).toContain('not a path')
    expect(bad({ command: 'bun x', routes: ['/share/*.json'] })).toContain('not a path')
    expect(bad({ command: 'bun x', routes: ['/../etc'] })).toContain('not a path')
    expect(parseServerConfig(null)).toMatchObject({ error: expect.stringContaining('must be an object') })
  })

  test('matchServerRoute: an exact path is exact, a /* prefix covers itself and below', () => {
    const routes = ['/api/*', '/signin', '/share/*']
    expect(matchServerRoute(routes, '/api/me')).toBe(true)
    expect(matchServerRoute(routes, '/api')).toBe(true)
    expect(matchServerRoute(routes, '/apiary')).toBe(false)
    expect(matchServerRoute(routes, '/signin')).toBe(true)
    expect(matchServerRoute(routes, '/signin/')).toBe(true)
    expect(matchServerRoute(routes, '/signin/oauth')).toBe(false)
    expect(matchServerRoute(routes, '/share')).toBe(true)
    expect(matchServerRoute(routes, '/share/c/123')).toBe(true)
    expect(matchServerRoute(routes, '/shared')).toBe(false)
    expect(matchServerRoute(routes, '/')).toBe(false)
    expect(matchServerRoute(routes, '/lessons/intro?x=1')).toBe(false)
  })

  test('the runtime keeps /agent/* and /diagnostics whatever the site declares', () => {
    // A fully-SSR site declares `/*`; the runtime's control plane (canvas SSE,
    // dist-files, publish-artifact, publish-build, server-info, LSP) and the
    // diagnostics surface are registered AFTER the declared-route middleware,
    // so a match here would proxy them into the project's server.
    expect(matchServerRoute(['/*'], '/agent/dist-files')).toBe(false)
    expect(matchServerRoute(['/*'], '/agent/canvas/stream')).toBe(false)
    expect(matchServerRoute(['/*'], '/agent/server-info')).toBe(false)
    expect(matchServerRoute(['/*'], '/agent/lsp/ready')).toBe(false)
    expect(matchServerRoute(['/*'], '/diagnostics')).toBe(false)
    expect(matchServerRoute(['/*'], '/diagnostics/health')).toBe(false)
    expect(matchServerRoute(['/agent/*'], '/agent/publish-build')).toBe(false)
    expect(matchServerRoute(['/agent'], '/agent')).toBe(false)
    expect(isReservedRuntimePath('/agent')).toBe(true)
    expect(isReservedRuntimePath('/agent/dist-files')).toBe(true)
    expect(isReservedRuntimePath('/diagnostics')).toBe(true)
    // Everything outside the reserved prefixes still belongs to the site.
    expect(matchServerRoute(['/*'], '/agentx')).toBe(true)
    expect(matchServerRoute(['/*'], '/diagnostics-foo')).toBe(true)
    expect(matchServerRoute(['/*'], '/signin')).toBe(true)
    expect(matchServerRoute(['/*'], '/api/me')).toBe(true)
    expect(isReservedRuntimePath('/agency')).toBe(false)
  })

  test('only the config and server/** make the running server stale', () => {
    expect(touchesStaticServerSource('shogo.preview.json')).toBe(true)
    expect(touchesStaticServerSource('server/serve.ts')).toBe(true)
    expect(touchesStaticServerSource('server')).toBe(true)
    expect(touchesStaticServerSource('src/pages/index.astro')).toBe(false)
    expect(touchesStaticServerSource('serverside.txt')).toBe(false)
  })
})

/** A build script that writes both a page and a 404 page, so the static serve can use it. */
const BUILD_WITH_404 = [
  "const fs = require('fs')",
  "const out = process.argv[2] || 'dist'",
  'fs.mkdirSync(out, { recursive: true })',
  "fs.writeFileSync(out + '/index.html', '<p>home</p>')",
  "fs.writeFileSync(out + '/404.html', '<p>missing</p>')",
].join('\n')

/** The project's OWN server: `/signin` redirects, everything else 404s (no /health). */
const SERVE_SCRIPT = (label: string) =>
  [
    "const http = require('http')",
    'http',
    '  .createServer((req, res) => {',
    "    if (req.url === '/signin') {",
    `      res.writeHead(302, { Location: 'https://studio.example/api/learn/sso', 'Set-Cookie': 'session=${label}; Path=/' })`,
    '      res.end()',
    '      return',
    '    }',
    "    res.writeHead(404, { 'content-type': 'text/plain' })",
    `    res.end('${label} not found')`,
    '  })',
    '  .listen(Number(process.env.PORT))',
  ].join('\n')

async function waitForAsync(check: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await check().catch(() => false))) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 150))
  }
}

describe('PreviewManager runs the custom stack\u2019s own server', () => {
  test('starts the command after the build, treats a 404 on the port as healthy, and restarts it on a server change', async () => {
    const dir = project({
      '.tech-stack': 'custom',
      'build.cjs': BUILD_WITH_404,
      'shogo.preview.json': JSON.stringify({
        build: 'bun build.cjs',
        server: { command: 'bun server/serve.cjs', routes: ['/signin', '/share/*'] },
      }),
      'server/serve.cjs': SERVE_SCRIPT('first'),
    })
    const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 0 })
    try {
      const started = await pm.start()
      expect(started.mode).toBe('static-build+server (background)')

      await waitForAsync(async () => pm.apiServerPhase === 'healthy', 40_000)
      const port = pm.apiServerPort
      expect(port).not.toBeNull()

      // The site itself is built, and it ships a 404 page the static serve uses.
      expect(readFileSync(join(dir, 'dist/index.html'), 'utf8')).toBe('<p>home</p>')
      await waitForAsync(async () => pm.staticNotFoundDocument === '404.html')

      expect(pm.matchesCustomServerRoute('/signin')).toBe(true)
      expect(pm.matchesCustomServerRoute('/share/c/123')).toBe(true)
      expect(pm.matchesCustomServerRoute('/about')).toBe(false)
      expect(pm.matchesCustomServerRoute('/api/me')).toBe(false)
      expect(await pm.fetchActiveRoutes()).toEqual({ routes: ['/signin', '/share/*'], routesSource: 'server' })

      // The runtime's proxy contract: a redirect is NOT followed and the
      // project's own Set-Cookie survives verbatim.
      const signin = await fetch(`http://127.0.0.1:${port}/signin`, { redirect: 'manual' })
      expect(signin.status).toBe(302)
      expect(signin.headers.get('location')).toBe('https://studio.example/api/learn/sso')
      expect(signin.headers.get('set-cookie')).toContain('session=first')

      // The server's own source changed: the running process is replaced.
      writeFileSync(join(dir, 'server/serve.cjs'), SERVE_SCRIPT('second'))
      await waitForAsync(async () => {
        const res = await fetch(`http://127.0.0.1:${pm.apiServerPort}/signin`, { redirect: 'manual' })
        return (res.headers.get('set-cookie') ?? '').includes('session=second')
      }, 40_000)
    } finally {
      pm.stop()
    }
  }, 120_000)

  test('a bad server block fails the preview with a shogo.preview.json error and never crashes the runtime', async () => {
    const dir = project({
      '.tech-stack': 'custom',
      'build.cjs': BUILD_WITH_404,
      'shogo.preview.json': JSON.stringify({
        build: 'bun build.cjs',
        server: { command: '', routes: ['/signin'] },
      }),
    })
    const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 0 })
    try {
      await pm.start()
      await waitFor(() => pm.getStatus().phase === 'failed')
      const status = pm.getStatus()
      expect(status.errors.setup).toContain('shogo.preview.json: "server".command')
      // No sidecar was spawned for a config that could not be honoured.
      expect(status.apiServerPhase).toBe('idle')
      expect(pm.customServer).toBeNull()
    } finally {
      pm.stop()
    }
  }, 60_000)

  test('a published image boots its own server without rebuilding dist/', async () => {
    const dir = project({
      '.tech-stack': 'custom',
      'build.cjs': [
        "const fs = require('fs')",
        "fs.writeFileSync('built.marker', 'the build ran')",
        BUILD_WITH_404,
      ].join('\n'),
      'shogo.preview.json': JSON.stringify({
        build: 'bun build.cjs',
        server: { command: 'bun server/serve.cjs', routes: ['/signin'] },
      }),
      'server/serve.cjs': SERVE_SCRIPT('image'),
      // Baked in at image build time (SHO-308 §2) — boot must serve it as-is.
      'dist/index.html': '<p>baked</p>',
    })
    const previous = process.env.SHOGO_PREBUILT_IMAGE
    process.env.SHOGO_PREBUILT_IMAGE = 'true'
    const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 0 })
    try {
      expect(publishedBootPlan().fromImage).toBe(true)
      await pm.start()
      expect(pm.getStatus().phase).toBe('ready')

      await waitForAsync(async () => pm.apiServerPhase === 'healthy', 40_000)
      expect(pm.apiServerPort).not.toBeNull()
      const signin = await fetch(`http://127.0.0.1:${pm.apiServerPort}/signin`, { redirect: 'manual' })
      expect(signin.status).toBe(302)

      // No install, no rebuild, no watcher: the artifact is the one the image
      // carries, and the build command never ran.
      expect(readFileSync(join(dir, 'dist/index.html'), 'utf8')).toBe('<p>baked</p>')
      expect(existsSync(join(dir, 'built.marker'))).toBe(false)
    } finally {
      pm.stop()
      if (previous === undefined) delete process.env.SHOGO_PREBUILT_IMAGE
      else process.env.SHOGO_PREBUILT_IMAGE = previous
    }
  }, 120_000)

  test('an image that carries no dist/ still builds, like any preview', async () => {
    const dir = project({
      '.tech-stack': 'custom',
      'build.cjs': BUILD_WITH_404,
      'shogo.preview.json': JSON.stringify({
        build: 'bun build.cjs',
        server: { command: 'bun server/serve.cjs', routes: ['/signin'] },
      }),
      'server/serve.cjs': SERVE_SCRIPT('noartifact'),
    })
    const previous = process.env.SHOGO_PREBUILT_IMAGE
    process.env.SHOGO_PREBUILT_IMAGE = 'true'
    const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 0 })
    try {
      await pm.start()
      await waitForAsync(async () => pm.getStatus().phase === 'ready', 40_000)
      expect(readFileSync(join(dir, 'dist/index.html'), 'utf8')).toBe('<p>home</p>')
      await waitForAsync(async () => pm.apiServerPhase === 'healthy', 40_000)
    } finally {
      pm.stop()
      if (previous === undefined) delete process.env.SHOGO_PREBUILT_IMAGE
      else process.env.SHOGO_PREBUILT_IMAGE = previous
    }
  }, 120_000)

  test('a custom project with a valid server block is server-backed; a missing or bad one is not', async () => {
    const dir = project({
      '.tech-stack': 'custom',
      'build.cjs': BUILD_WITH_404,
      'shogo.preview.json': '{"build":"bun build.cjs"}',
    })
    const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 0 })
    try {
      expect(pm.hasCustomServer).toBe(false)
      expect(pm.customServer).toBeNull()
      expect(pm.staticNotFoundDocument).toBeNull()
      await pm.start()
      // No `server` block: exactly today's static build, no sidecar.
      await waitForAsync(async () => pm.getStatus().phase === 'ready')
      expect(pm.getStatus().apiServerPhase).toBe('idle')
      expect(pm.getStatus().apiReady).toBe(true)
    } finally {
      pm.stop()
    }
  }, 60_000)
})
