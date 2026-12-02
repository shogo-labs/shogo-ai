// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-656, end to end: `shogo project push` has to land in the project runtime.
 *
 * The card's acceptance criteria are a round trip, and each one is checked here
 * against the real halves rather than a mock of the seam that disagreed:
 *
 *   - the real {@link CloudFileTransport} pushes over real HTTP to the real
 *     `workspaceFileRoutes` the runtime serves, through an agent-proxy that
 *     behaves like `apps/api`'s (that proxy is the only thing stubbed: it just
 *     forwards the request and records it, so the test can prove *which* route
 *     the push used);
 *   - the pod's workspace is a real git repo, so "the push survives a suspend"
 *     is proven by flushing and then cloning the repo into a fresh directory —
 *     what a restored pod hydrates from;
 *   - `--delete-remote` runs against a real pod state that carries the files a
 *     pod writes for itself, which is how the bug that shipped with the first
 *     cut of this feature (a push deleting `.tech-stack`) gets caught.
 *
 * Nothing here reaches the S3 mirror — the bug being fixed is that the mirror
 * was the *only* thing a push wrote, and no cloud runtime hydrates from it.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Hono } from 'hono'

import { workspaceFileRoutes } from '../packages/agent-runtime/src/workspace-file-routes'
import { CloudFileTransport } from '../packages/sdk/src/projects/cloud-file-transport'

let root = ''
let localDir = ''
let runtimeDir = ''
let pullDir = ''
let restoredDir = ''
let apiUrl = ''
let runtimeServer: ReturnType<typeof Bun.serve>
let proxyServer: ReturnType<typeof Bun.serve>

/** Every request the agent-proxy forwarded, as `METHOD /path?query`. */
const proxied: string[] = []
/** `POST /agent/git-flush` landings — `push` must do this itself. */
let flushCalls = 0

/**
 * The bytes are deliberately not valid UTF-8: a base64/JSON hop or a UTF-8
 * decode anywhere in the path corrupts them, and only a binary file shows it.
 */
const BINARY = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80, 0x81, 0x00, 0x7f])

const PUSHED: Record<string, string | Uint8Array> = {
  'package.json': '{"name":"bench","private":true}\n',
  'src/App.tsx': 'export default function App() {\n  return null\n}\n',
  'src/lib/util.ts': 'export const answer = 42\n',
  // A space in the name: the transport percent-encodes per segment, and a
  // broken encoding silently writes to the wrong file or 404s.
  'docs/Hello world.md': '# Hello\n\nspaces in the path\n',
  'public/logo.png': BINARY,
}

/** Written by the pod, on a path a push must never touch. */
const RUNTIME_OWNED: Record<string, string> = {
  '.tech-stack': 'runtime-stack\n',
  '.shogo/logs/console.log': 'pod log line\n',
}

function git(args: string[], cwd = runtimeDir): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' }).trim()
}

function commitWorkspace(message: string): void {
  git(['add', '-A'])
  try {
    git(['commit', '-q', '-m', message])
  } catch {
    /* nothing staged: already committed */
  }
}

const sha256 = (buf: Uint8Array) => createHash('sha256').update(buf).digest('hex')

function gitInit(dir: string): void {
  mkdirSync(dir, { recursive: true })
  git(['init', '-q', '-b', 'main'], dir)
  git(['config', 'user.email', 'qa@shogo.ai'], dir)
  git(['config', 'user.name', 'Shogo QA'], dir)
  git(['config', 'commit.gpgsign', 'false'], dir)
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sho656-push-'))
  localDir = join(root, 'local')
  runtimeDir = join(root, 'pod')
  pullDir = join(root, 'pull')
  restoredDir = join(root, 'restored')

  // ── The project on the user's machine ──────────────────────────
  for (const [path, content] of Object.entries(PUSHED)) {
    const abs = join(localDir, path)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  // Build output is never pushed (`walkLocal` walks around it).
  mkdirSync(join(localDir, 'dist'), { recursive: true })
  writeFileSync(join(localDir, 'dist', 'index.html'), '<html>built here, not on the pod</html>\n')
  // A local copy of pod-owned state: the push must not send it over the pod's.
  writeFileSync(join(localDir, '.tech-stack'), 'local-stack\n')

  // ── The pod's workspace, as a running runtime has it ───────────
  gitInit(runtimeDir)
  writeFileSync(join(runtimeDir, 'package.json'), '{"name":"stale"}\n')
  for (const [path, content] of Object.entries(RUNTIME_OWNED)) {
    mkdirSync(dirname(join(runtimeDir, path)), { recursive: true })
    writeFileSync(join(runtimeDir, path), content)
  }
  // Present on the pod, absent locally: `--delete-remote` must remove it.
  mkdirSync(join(runtimeDir, 'stale'), { recursive: true })
  writeFileSync(join(runtimeDir, 'stale', 'only-on-pod.ts'), 'export {}\n')
  commitWorkspace('pod initial state')

  // ── The runtime app: the real workspace file routes + git-flush ─
  const runtimeApp = workspaceFileRoutes({
    workspaceDir: runtimeDir,
    filesDir: join(runtimeDir, 'files'),
    getProjectRoot: () => runtimeDir,
  })
  runtimeApp.post('/agent/git-flush', (c) => {
    flushCalls += 1
    commitWorkspace('pod flush')
    return c.json({ ok: true, flushed: true, sha: git(['rev-parse', 'HEAD']) })
  })
  runtimeServer = Bun.serve({ port: 0, fetch: runtimeApp.fetch })

  // ── The API's agent-proxy: forwards, and records what it forwarded ─
  const proxy = new Hono()
  proxy.all('/api/projects/:projectId/agent-proxy/*', async (c) => {
    const url = new URL(c.req.url)
    const prefix = `/api/projects/${c.req.param('projectId')}/agent-proxy`
    const path = url.pathname.slice(prefix.length)
    proxied.push(`${c.req.method} ${path}${url.search}`)

    const init: RequestInit = { method: c.req.method }
    const contentType = c.req.header('content-type')
    if (contentType) init.headers = { 'content-type': contentType }
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') init.body = await c.req.arrayBuffer()

    const res = await fetch(`http://127.0.0.1:${runtimeServer.port}${path}${url.search}`, init)
    return new Response(res.body, { status: res.status, headers: res.headers })
  })
  proxyServer = Bun.serve({ port: 0, fetch: proxy.fetch })
  apiUrl = `http://127.0.0.1:${proxyServer.port}`
})

afterAll(() => {
  runtimeServer?.stop(true)
  proxyServer?.stop(true)
  rmSync(root, { recursive: true, force: true })
})

function transportFor(localDir: string, target?: 'runtime' | 's3-mirror') {
  return new CloudFileTransport({
    apiUrl,
    apiKey: 'shogo_sk_qa',
    projectId: 'proj-656',
    localDir,
    concurrency: 4,
    // One attempt: a cold-start retry loop has nothing to wait for here and
    // would only turn a real failure into a 10-second test.
    retry: { attempts: 1 },
    ...(target ? { target } : {}),
  })
}

describe('SHO-656 — push → runtime → pull', () => {
  let uploaded: number

  test('push sends every file to the runtime, never to the S3 mirror', async () => {
    const stats = await transportFor(localDir).uploadAll({ deleteRemote: true })

    expect(stats.errors).toEqual([])
    expect(stats.uploaded).toBe(Object.keys(PUSHED).length)
    uploaded = stats.uploaded

    // Every request went through the agent-proxy to a runtime route.
    expect(proxied.length).toBeGreaterThan(0)
    for (const request of proxied) {
      expect(request).toMatch(/^(PUT|DELETE|GET|POST) \/agent\//)
    }
    // The mirror's routes must not appear at all (SHO-656: they were the
    // *only* thing a push wrote, and no cloud runtime hydrates from them).
    expect(proxied.filter((r) => r.includes('/s3/presign') || r.includes('/workspace/manifest'))).toEqual([])

    // The pod really has the bytes — read them back from the runtime itself.
    for (const [path, expected] of Object.entries(PUSHED)) {
      const res = await fetch(`http://127.0.0.1:${runtimeServer.port}/agent/workspace/download/${path}`)
      expect(res.status).toBe(200)
      const onPod = new Uint8Array(await res.arrayBuffer())
      const buf = typeof expected === 'string' ? Buffer.from(expected, 'utf-8') : expected
      expect(sha256(onPod)).toBe(sha256(buf))
    }

    // Build output stays where it was built.
    expect(existsSync(join(runtimeDir, 'dist'))).toBe(false)
  })

  test('the manifest behind a push is the runtime file index, with real sizes', async () => {
    const manifest = await transportFor(localDir).listManifest()
    const byPath = new Map(manifest.map((entry) => [entry.path, entry]))

    // `stat=1` — a runtime that predates it answers with paths only (size 0),
    // and then a push cannot tell a stale file from a current one.
    expect(proxied.some((r) => r.includes('/agent/workspace/file-list?scope=project&stat=1'))).toBe(true)

    for (const [path, content] of Object.entries(PUSHED)) {
      const entry = byPath.get(path)
      expect(entry).toBeDefined()
      const size = typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength
      expect(entry!.size).toBe(size)
    }
  })

  test('push leaves the machine-state the pod wrote for itself alone', () => {
    // `--delete-remote` deleted only the genuinely stale file...
    expect(existsSync(join(runtimeDir, 'stale', 'only-on-pod.ts'))).toBe(false)
    expect(readdirSync(join(runtimeDir, 'stale'))).toEqual([])

    // ...and the pod's own files are byte-identical, even though the local
    // copy of `.tech-stack` says something else.
    for (const [path, content] of Object.entries(RUNTIME_OWNED)) {
      expect(readFileSync(join(runtimeDir, path), 'utf-8')).toBe(content)
    }
    expect(readFileSync(join(localDir, '.tech-stack'), 'utf-8')).toBe('local-stack\n')
  })

  test('a targeted push refuses to write the machine-state paths at all', async () => {
    const before = Object.fromEntries(
      Object.keys(RUNTIME_OWNED).map((path) => [path, readFileSync(join(runtimeDir, path), 'utf-8')]),
    )
    const stats = await transportFor(localDir).uploadFiles(Object.keys(RUNTIME_OWNED))

    expect(stats.uploaded).toBe(0)
    expect(stats.errors).toEqual([])
    for (const [path, content] of Object.entries(before)) {
      expect(readFileSync(join(runtimeDir, path), 'utf-8')).toBe(content)
    }
  })

  test('push commits the workspace, so a suspend cannot lose it', () => {
    // `uploadAll` flushes by itself — a push that never commits is a push a
    // suspend silently reverts.
    expect(flushCalls).toBeGreaterThan(0)

    const tracked = git(['ls-tree', '-r', '--name-only', 'HEAD']).split('\n')
    for (const path of Object.keys(PUSHED)) expect(tracked).toContain(path)

    // A restored pod clones the durable repo: everything the push sent is in
    // the restored workspace, byte for byte.
    git(['clone', '-q', runtimeDir, restoredDir], root)
    for (const [path, content] of Object.entries(PUSHED)) {
      const restored = readFileSync(join(restoredDir, path))
      const expected = typeof content === 'string' ? Buffer.from(content, 'utf-8') : Buffer.from(content)
      expect(sha256(restored)).toBe(sha256(expected))
    }
  })

  test('pull reads back exactly what push wrote', async () => {
    mkdirSync(pullDir, { recursive: true })
    const transport = transportFor(pullDir)
    // Pull is the whole pod workspace, machine-state included — so the count
    // that matters is "every file the runtime lists arrived", not "only the
    // files this push sent".
    const manifest = await transport.listManifest()
    const stats = await transport.downloadAll()

    expect(stats.errors).toEqual([])
    expect(stats.downloaded).toBe(manifest.length)
    expect(manifest.length).toBeGreaterThan(uploaded)

    for (const [path, content] of Object.entries(PUSHED)) {
      const pulled = readFileSync(join(pullDir, path))
      const expected = typeof content === 'string' ? Buffer.from(content, 'utf-8') : Buffer.from(content)
      expect(sha256(pulled)).toBe(sha256(expected))
    }
  })
})
