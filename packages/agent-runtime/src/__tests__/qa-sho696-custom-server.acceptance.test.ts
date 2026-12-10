// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance for SHO-696 — a `custom`-stack project running its own server
 * beside its static build, from the browser's side of the contract.
 *
 * Nothing here is a mock of the routing: the real `PreviewManager` spawns the
 * project's server, the real `proxyCustomServer` (the runtime's
 * `redirect: 'manual'` proxy) forwards a declared route, and the real
 * `serveDistResponse` serves everything else out of the built `dist/`. The
 * project's server appends every request it receives to a log file, so
 * "an undeclared path never reaches the server" and "the `/p/<id>` prefix is
 * stripped before the forward" are assertions about the server's own record.
 *
 *   bun test packages/agent-runtime/src/__tests__/qa-sho696-custom-server.acceptance.test.ts
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PreviewManager } from '../preview-manager'
import { proxyCustomServer } from '../custom-server-proxy'
import { serveDistResponse, type DistServeContext } from '../dist-response'
import { parseWorkspacePreviewPath } from '../workspace-runtime-mode'

const dirs: string[] = []

function project(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'qa-sho696-'))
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

/** An Astro-shaped build: a home page, a nested lesson page, a 404 page, a hashed asset. */
const LEARN_BUILD = [
  "const fs = require('fs')",
  "const out = process.argv[2] || 'dist'",
  'fs.mkdirSync(out + "/lessons/intro", { recursive: true })',
  'fs.mkdirSync(out + "/_astro", { recursive: true })',
  `fs.writeFileSync(out + '/index.html', '<p>home</p>')`,
  `fs.writeFileSync(out + '/lessons/intro/index.html', '<p>lesson intro</p>')`,
  `fs.writeFileSync(out + '/404.html', '<p>404 not found</p>')`,
  `fs.writeFileSync(out + '/_astro/app.8f3a.js', 'console.log(1)')`,
].join('\n')

/** The project's OWN server: learn's five route families, and a log of every request. */
function learnServer(logPath: string): string {
  return [
    "const http = require('http')",
    "const fs = require('fs')",
    `const LOG = ${JSON.stringify(logPath)}`,
    'http',
    '  .createServer((req, res) => {',
    "    fs.appendFileSync(LOG, req.method + ' ' + req.url + '\\n')",
    "    const url = new URL(req.url, 'http://127.0.0.1')",
    '    const seen = { "x-seen-path": url.pathname }',
    "    if (url.pathname === '/signin') {",
    "      res.writeHead(302, { Location: 'https://studio.example/api/learn/sso?next=%2Flessons', 'Set-Cookie': 'learn_session=abc; Path=/; HttpOnly; SameSite=Lax', ...seen })",
    '      return res.end()',
    '    }',
    "    if (url.pathname === '/signout') {",
    "      res.writeHead(302, { Location: '/', ...seen })",
    '      return res.end()',
    '    }',
    "    if (url.pathname === '/api/me') {",
    '      res.writeHead(200, { "content-type": "application/json", ...seen })',
    '      return res.end(JSON.stringify({ user: null }))',
    '    }',
    "    if (url.pathname === '/api/lesson') {",
    '      res.writeHead(401, { "content-type": "application/json", ...seen })',
    '      return res.end(JSON.stringify({ error: "signed out" }))',
    '    }',
    "    if (url.pathname.startsWith('/share/c/')) {",
    '      res.writeHead(200, { "content-type": "text/html", ...seen })',
    '      return res.end(\'<h1>shared \' + url.pathname.slice("/share/c/".length) + \'</h1>\')',
    '    }',
    "    if (url.pathname.startsWith('/ingest/')) {",
    '      res.writeHead(204, seen)',
    '      return res.end()',
    '    }',
    '    res.writeHead(404, { "content-type": "text/plain", ...seen })',
    '    res.end("the project server has no " + url.pathname)',
    '  })',
    '  .listen(Number(process.env.PORT))',
  ].join('\n')
}

const LEARN_ROUTES = ['/api/*', '/signin', '/signout', '/share/*', '/ingest/*']

/** A learn-shaped project: the static build, the declared routes, and its own server. */
function learnProject(): { dir: string; log: string } {
  const dir = project({
    '.tech-stack': 'custom',
    'build.cjs': LEARN_BUILD,
    'shogo.preview.json': JSON.stringify({
      build: 'bun build.cjs',
      server: { command: 'bun server/serve.cjs', routes: LEARN_ROUTES },
    }),
  })
  const log = join(dir, 'requests.log')
  writeFileSync(log, '')
  mkdirSync(join(dir, 'server'), { recursive: true })
  writeFileSync(join(dir, 'server/serve.cjs'), learnServer(log))
  return { dir, log }
}

async function waitForAsync(check: () => Promise<boolean>, ms = 40_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!(await check().catch(() => false))) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise((r) => setTimeout(r, 150))
  }
}

const serveContext: DistServeContext = {
  injectHtml: (html) => html,
  renderBuildingPlaceholder: () => new Response('<p>building</p>', { status: 200 }),
}

/** Exactly what `server.ts` does for a static route: serve it out of the project's `dist/`. */
function serveStatic(dir: string, requestPath: string, notFoundDocument: string | null) {
  return serveDistResponse(
    { distDir: join(dir, 'dist'), requestPath, buildInFlight: false, notFoundDocument, method: 'GET' },
    serveContext,
  )
}

/** Exactly what `server.ts` does for a declared route: forward it to the project's server. */
function forward(
  pm: PreviewManager,
  target: string,
  init: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<Response> {
  const url = new URL(target, 'http://127.0.0.1')
  return proxyCustomServer({
    port: pm.apiServerPort!,
    path: url.pathname,
    search: url.search,
    method: init.method ?? 'GET',
    headers: new Headers(init.headers ?? {}),
    body: init.body ?? null,
  })
}

/**
 * Every request the project's server received, minus the runtime's own
 * readiness probe (`GET /health`, answered 404 and treated as healthy).
 */
function serverLog(logPath: string): string[] {
  return readFileSync(logPath, 'utf8').split('\n').filter((line) => line && line !== 'GET /health')
}

describe('SHO-696 AC 1: a custom project previews its own server beside its static build', () => {
  test('declared routes reach the server, everything else comes from dist/, and a miss is the 404 page', async () => {
    const { dir, log } = learnProject()
    const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 0 })
    try {
      await pm.start()
      await waitForAsync(async () => pm.apiServerPhase === 'healthy')
      expect(pm.apiServerPort).not.toBeNull()

      // The routing decisions the runtime makes, per declaration.
      for (const declared of ['/api/me', '/api/lesson?slug=intro', '/signin', '/signout', '/share/c/abc', '/ingest/track']) {
        expect(pm.matchesCustomServerRoute(declared)).toBe(true)
      }
      for (const staticPath of ['/', '/lessons/intro/', '/lessons/intro', '/_astro/app.8f3a.js', '/404.html']) {
        expect(pm.matchesCustomServerRoute(staticPath)).toBe(false)
      }

      // `/signin` is an SSO hand-off: a 302 to an off-origin host and a cookie,
      // both delivered as the project wrote them (no followed hop).
      const signin = await forward(pm, '/signin')
      expect(signin.status).toBe(302)
      expect(signin.headers.get('location')).toBe('https://studio.example/api/learn/sso?next=%2Flessons')
      expect(signin.headers.get('set-cookie')).toBe('learn_session=abc; Path=/; HttpOnly; SameSite=Lax')

      // A signed-out lesson fetch is the project's own 401, not a 404 and not the site.
      const lesson = await forward(pm, '/api/lesson?slug=intro')
      expect(lesson.status).toBe(401)
      expect(await lesson.json()).toEqual({ error: 'signed out' })
      expect(lesson.headers.get('x-seen-path')).toBe('/api/lesson')

      const shared = await forward(pm, '/share/c/abc123')
      expect(shared.status).toBe(200)
      expect(await shared.text()).toBe('<h1>shared abc123</h1>')

      const ingest = await forward(pm, '/ingest/track', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ event: 'view' }),
      })
      expect(ingest.status).toBe(204)

      // The document pages are the build's, served straight from dist/.
      expect(await (await serveStatic(dir, '/', pm.staticNotFoundDocument))!.text()).toContain('home')
      expect(await (await serveStatic(dir, '/lessons/intro/', pm.staticNotFoundDocument))!.text()).toContain('lesson intro')

      // AC 1 item 6: an unknown document is the build's own 404 page, with status 404.
      const missing = (await serveStatic(dir, '/no-such-lesson', pm.staticNotFoundDocument))!
      expect(missing.status).toBe(404)
      expect(await missing.text()).toContain('404 not found')

      // A missing *asset* is a real 404, never the index or the 404 document.
      expect(await serveStatic(dir, '/_astro/gone.9c0f.js', pm.staticNotFoundDocument)).toBeNull()

      // The server saw exactly the four requests the declared routes produced —
      // no static document, and nothing it was not declared to answer.
      expect(serverLog(log).map((line) => line.split(' ')[0])).toEqual(['GET', 'GET', 'GET', 'POST'])
      expect(serverLog(log).map((line) => line.split(' ')[1])).toEqual([
        '/signin',
        '/api/lesson?slug=intro',
        '/share/c/abc123',
        '/ingest/track',
      ])
    } finally {
      pm.stop()
    }
  }, 120_000)

  test('a workspace member serves the project server at /p/<id>/ with the prefix stripped', async () => {
    const { dir, log } = learnProject()
    const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 0 })
    try {
      await pm.start()
      await waitForAsync(async () => pm.apiServerPhase === 'healthy')

      // `customServerRouteTarget` (server.ts) parses the member path and hands the
      // manager the remainder; that remainder is what gets forwarded.
      const parsed = parseWorkspacePreviewPath('/p/ckv9qz3ua0001qz7f2v0b4k9e/share/c/member')
      expect(parsed).toEqual({ projectId: 'ckv9qz3ua0001qz7f2v0b4k9e', rest: '/share/c/member' })
      expect(pm.matchesCustomServerRoute(parsed!.rest)).toBe(true)

      const shared = await forward(pm, parsed!.rest)
      expect(shared.status).toBe(200)
      expect(await shared.text()).toBe('<h1>shared member</h1>')
      // The project's server never sees `/p/<id>` — Astro's router would 404 it.
      expect(serverLog(log)).toEqual(['GET /share/c/member'])

      // A member path the project did not declare stays static.
      const staticMember = parseWorkspacePreviewPath('/p/ckv9qz3ua0001qz7f2v0b4k9e/lessons/intro/')
      expect(pm.matchesCustomServerRoute(staticMember!.rest)).toBe(false)
      expect(await (await serveStatic(dir, staticMember!.rest, pm.staticNotFoundDocument))!.text()).toContain('lesson intro')
      expect(serverLog(log)).toEqual(['GET /share/c/member'])
    } finally {
      pm.stop()
    }
  }, 120_000)
})

describe('SHO-696 AC 3: a project without a server block behaves exactly as it does today', () => {
  test('no sidecar, no declared routes, and a miss keeps the index fallback', async () => {
    const dir = project({
      '.tech-stack': 'custom',
      'build.cjs': [
        "const fs = require('fs')",
        "fs.mkdirSync('dist', { recursive: true })",
        `fs.writeFileSync('dist/index.html', '<p>home</p>')`,
      ].join('\n'),
      'shogo.preview.json': JSON.stringify({ build: 'bun build.cjs' }),
    })
    const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 0 })
    try {
      await pm.start()
      await waitForAsync(async () => pm.getStatus().phase === 'ready')

      expect(pm.hasCustomServer).toBe(false)
      // This build ships no 404.html, so a miss keeps the index fallback a
      // static-build project has always had.
      expect(pm.staticNotFoundDocument).toBeNull()
      expect(pm.matchesCustomServerRoute('/api/me')).toBe(false)
      expect(pm.apiServerPort).toBeNull()

      const unknown = (await serveStatic(dir, '/no-such-page', pm.staticNotFoundDocument))!
      expect(unknown.status).toBe(200)
      expect(await unknown.text()).toContain('home')
    } finally {
      pm.stop()
    }
  }, 120_000)
})

describe('SHO-696: a declared route can never take over the runtime\'s own paths', () => {
  test('a site that declares /* still leaves /agent/* and /diagnostics to the runtime', async () => {
    const dir = project({
      '.tech-stack': 'custom',
      'build.cjs': LEARN_BUILD,
      'shogo.preview.json': JSON.stringify({
        build: 'bun build.cjs',
        server: { command: 'bun server/serve.cjs', routes: ['/*'] },
      }),
      'server/serve.cjs': learnServer(join(tmpdir(), 'qa-sho696-unused.log')),
    })
    const pm = new PreviewManager({ workspaceDir: dir, runtimePort: 0 })
    try {
      expect(pm.hasCustomServer).toBe(true)
      for (const owned of ['/agent', '/agent/dist-files', '/agent/publish-build', '/agent/canvas/stream', '/agent/server-info', '/diagnostics']) {
        expect(pm.matchesCustomServerRoute(owned)).toBe(false)
      }
      // Everything else on a fully-SSR site is the site's own server.
      expect(pm.matchesCustomServerRoute('/')).toBe(true)
      expect(pm.matchesCustomServerRoute('/lessons/intro/')).toBe(true)
      expect(pm.matchesCustomServerRoute('/agency')).toBe(true)
    } finally {
      pm.stop()
    }
  })
})
