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
import { resolveStaticBuildPlan, runStaticBuild, readStaticBuildConfig } from '../static-build'
import { PreviewManager } from '../preview-manager'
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
