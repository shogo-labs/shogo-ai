// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, it } from 'bun:test'
import {
  CloudFileTransport,
  type CloudFileTransportOptions,
  type FsAdapter,
  type ManifestEntry,
} from '../cloud-file-transport'

/**
 * Every pre-existing test here exercises the `s3-mirror` backend (presign +
 * `/workspace/manifest`), which is what the worker auto-pull and the desktop
 * cloud-pull still use. The `runtime` backend — the default — has its own
 * block at the bottom. `retry.delayMs` is zeroed so a retry test never sleeps.
 */
function mirror(opts: CloudFileTransportOptions): CloudFileTransport {
  return new CloudFileTransport({ target: 's3-mirror', retry: { delayMs: () => 0 }, ...opts })
}

// ---------------------------------------------------------------------------
// In-memory FsAdapter — keeps tests sync-style + cross-platform. Mirrors the
// "fake S3" pattern used in apps/api/src/__tests__/files-route.test.ts.
// ---------------------------------------------------------------------------

interface FakeFile {
  type: 'file' | 'dir'
  data?: Uint8Array
  mtimeMs?: number
}

function makeFs(initial: Record<string, string | Uint8Array> = {}): FsAdapter & {
  state: Map<string, FakeFile>
  writes: Array<{ path: string; bytes: number }>
} {
  const state = new Map<string, FakeFile>()
  const writes: Array<{ path: string; bytes: number }> = []
  for (const [path, content] of Object.entries(initial)) {
    const bytes = typeof content === 'string' ? new TextEncoder().encode(content) : content
    state.set(path, { type: 'file', data: bytes, mtimeMs: Date.now() })
    // implicit parent dirs
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i++) {
      const dir = parts.slice(0, i).join('/')
      if (dir && !state.has(dir)) state.set(dir, { type: 'dir' })
    }
  }
  return {
    state,
    writes,
    async readFile(path) {
      const e = state.get(path)
      if (!e || e.type !== 'file') throw new Error(`ENOENT: ${path}`)
      return e.data!
    },
    async writeFile(path, data) {
      writes.push({ path, bytes: data.byteLength })
      const parts = path.split('/')
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/')
        if (dir && !state.has(dir)) state.set(dir, { type: 'dir' })
      }
      state.set(path, { type: 'file', data, mtimeMs: Date.now() })
    },
    async mkdir(path) {
      const parts = path.split('/')
      for (let i = 1; i <= parts.length; i++) {
        const dir = parts.slice(0, i).join('/')
        if (dir && !state.has(dir)) state.set(dir, { type: 'dir' })
      }
    },
    async unlink(path) {
      state.delete(path)
    },
    async stat(path) {
      const e = state.get(path)
      if (!e) throw new Error(`ENOENT: ${path}`)
      return {
        size: e.data?.byteLength ?? 0,
        mtimeMs: e.mtimeMs ?? 0,
        isDirectory: () => e.type === 'dir',
      }
    },
    async readdir(path) {
      const prefix = path.endsWith('/') ? path : path + '/'
      const out: Array<{ name: string; isDirectory: () => boolean; isFile: () => boolean }> = []
      for (const [p, e] of state) {
        if (p.startsWith(prefix) && !p.slice(prefix.length).includes('/')) {
          const name = p.slice(prefix.length)
          out.push({
            name,
            isDirectory: () => e.type === 'dir',
            isFile: () => e.type === 'file',
          })
        }
      }
      return out
    },
    async rename(src, dest) {
      // Move all entries with the src prefix to dest
      const entries: Array<[string, FakeFile]> = []
      for (const [p, e] of state) {
        if (p === src || p.startsWith(src + '/')) {
          entries.push([p, e])
        }
      }
      for (const [p, e] of entries) {
        state.delete(p)
        const newPath = p === src ? dest : dest + p.slice(src.length)
        state.set(newPath, e)
      }
    },
    async rm(path) {
      const toDelete: string[] = []
      for (const p of state.keys()) {
        if (p === path || p.startsWith(path + '/')) toDelete.push(p)
      }
      for (const p of toDelete) state.delete(p)
    },
  }
}

// ---------------------------------------------------------------------------
// Fake fetch — script the responses by URL pattern.
// ---------------------------------------------------------------------------

interface RecordedRequest {
  url: string
  method: string
  body?: string
  /** The body's bytes when it was sent as binary (a runtime file upload). */
  raw?: Uint8Array
  headers?: Record<string, string>
}

function makeFetch(handler: (req: RecordedRequest) => Response): {
  fetchImpl: typeof fetch
  requests: RecordedRequest[]
} {
  const requests: RecordedRequest[] = []
  const fetchImpl = (async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.url
    const headers = Object.fromEntries(
      Object.entries(init?.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]),
    )
    const raw = init?.body instanceof Uint8Array ? (init.body as Uint8Array) : undefined
    const body =
      init?.body && typeof init.body !== 'object'
        ? String(init.body)
        : raw
          ? new TextDecoder().decode(raw)
          : undefined
    const req = { url, method: init?.method ?? 'GET', body, raw, headers }
    requests.push(req)
    return handler(req)
  }) as unknown as typeof fetch
  return { fetchImpl, requests }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const apiUrl = 'https://api.test'
const apiKey = 'shogo_sk_test'
const projectId = 'proj-1'

describe('CloudFileTransport', () => {
  describe('constructor', () => {
    it('rejects missing required options', () => {
      expect(() => mirror({ apiUrl: '', apiKey, projectId, localDir: '/x' })).toThrow(/apiUrl/)
      expect(() => mirror({ apiUrl, apiKey: '', projectId, localDir: '/x' })).toThrow(/apiKey/)
      expect(() => mirror({ apiUrl, apiKey, projectId: '', localDir: '/x' })).toThrow(/projectId/)
      expect(() => mirror({ apiUrl, apiKey, projectId, localDir: '' })).toThrow(/localDir/)
    })

    it('trims trailing slashes from apiUrl', () => {
      const t = mirror({
        apiUrl: 'https://api.test///',
        apiKey,
        projectId,
        localDir: '/x',
      })
      expect((t as any).apiUrl).toBe('https://api.test')
    })
  })

  describe('listManifest', () => {
    it('GETs the manifest endpoint with auth and returns files', async () => {
      const manifestFiles: ManifestEntry[] = [
        { path: 'src/App.tsx', size: 100, lastModified: '2026-05-15T00:00:00Z', etag: null },
        { path: 'package.json', size: 50, lastModified: '2026-05-15T00:00:00Z', etag: null },
      ]
      const { fetchImpl, requests } = makeFetch(() =>
        new Response(JSON.stringify({ ok: true, projectId, files: manifestFiles, source: 's3', generatedAt: '' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      const fs = makeFs()
      const transport = mirror({ apiUrl, apiKey, projectId, localDir: '/local', fetchImpl, fs })
      const files = await transport.listManifest()
      expect(files).toEqual(manifestFiles)
      expect(requests[0]?.url).toBe(`${apiUrl}/api/projects/${projectId}/workspace/manifest?source=s3`)
      expect(requests[0]?.headers?.authorization).toBe(`Bearer ${apiKey}`)
    })

    it('throws with manifest_failed prefix on non-2xx', async () => {
      const { fetchImpl } = makeFetch(() => new Response('boom', { status: 500 }))
      const transport = mirror({ apiUrl, apiKey, projectId, localDir: '/local', fetchImpl, fs: makeFs() })
      await expect(transport.listManifest()).rejects.toThrow(/manifest_failed/)
    })

    it('applies include filter to the returned manifest', async () => {
      const files: ManifestEntry[] = [
        { path: 'src/A.tsx', size: 1, lastModified: null, etag: null },
        { path: 'docs/X.md', size: 1, lastModified: null, etag: null },
      ]
      const { fetchImpl } = makeFetch(() =>
        new Response(JSON.stringify({ ok: true, projectId, files, source: 's3', generatedAt: '' }), { status: 200 }),
      )
      const transport = mirror({
        apiUrl, apiKey, projectId, localDir: '/local',
        fetchImpl, fs: makeFs(),
        include: ['src/**'],
      })
      const result = await transport.listManifest()
      expect(result.map((f) => f.path)).toEqual(['src/A.tsx'])
    })
  })

  describe('downloadAll', () => {
    function scriptDownload(manifest: ManifestEntry[], fileContents: Record<string, string>) {
      return makeFetch((req) => {
        if (req.url.includes('/workspace/manifest')) {
          return new Response(JSON.stringify({ ok: true, projectId, files: manifest, source: 's3', generatedAt: '' }), { status: 200 })
        }
        if (req.url.endsWith('/s3/presign')) {
          const body = JSON.parse(req.body!) as { files: Array<{ path: string; action: string }> }
          return new Response(
            JSON.stringify({
              ok: true,
              urls: body.files.map((f) => ({ path: f.path, action: f.action, url: `https://download.test/${f.path}` })),
            }),
            { status: 200 },
          )
        }
        if (req.url.startsWith('https://download.test/')) {
          const path = req.url.slice('https://download.test/'.length)
          const content = fileContents[path]
          if (content == null) return new Response('not found', { status: 404 })
          return new Response(content, { status: 200 })
        }
        return new Response('unhandled', { status: 500 })
      })
    }

    it('downloads via batch presign + per-file GET and writes atomically', async () => {
      const manifest: ManifestEntry[] = [
        { path: 'src/App.tsx', size: 5, lastModified: null, etag: null },
        { path: 'package.json', size: 3, lastModified: null, etag: null },
      ]
      const { fetchImpl, requests } = scriptDownload(manifest, {
        'src/App.tsx': 'hello',
        'package.json': '{}',
      })
      const fs = makeFs()
      const events: any[] = []
      const transport = mirror({
        apiUrl, apiKey, projectId, localDir: '/local',
        fetchImpl, fs, onProgress: (e) => events.push(e),
      })

      const stats = await transport.downloadAll()

      expect(stats.downloaded).toBe(2)
      expect(stats.errors).toEqual([])
      // Files landed in the final localDir (post-rename)
      expect(new TextDecoder().decode((await fs.readFile('/local/src/App.tsx')))).toBe('hello')
      expect(new TextDecoder().decode((await fs.readFile('/local/package.json')))).toBe('{}')
      // Presign call carries the auth header
      const presignReq = requests.find((r) => r.url.endsWith('/s3/presign'))!
      expect(presignReq.headers?.authorization).toBe(`Bearer ${apiKey}`)
      // Progress callback fired for each file
      expect(events.filter((e) => e.kind === 'download')).toHaveLength(2)
      // Staging dir was renamed away
      expect(fs.state.has('/local.shogo-pull-tmp')).toBe(false)
    })

    it('throws and leaves staging dir intact when any download fails', async () => {
      const manifest: ManifestEntry[] = [
        { path: 'a.ts', size: 1, lastModified: null, etag: null },
        { path: 'b.ts', size: 1, lastModified: null, etag: null },
      ]
      const { fetchImpl } = scriptDownload(manifest, { 'a.ts': 'A' })
      // b.ts will 404 → counted as error.
      const fs = makeFs()
      const transport = mirror({ apiUrl, apiKey, projectId, localDir: '/local', fetchImpl, fs })
      await expect(transport.downloadAll()).rejects.toThrow(/Pull aborted/)
      // Live dir untouched
      expect(fs.state.has('/local')).toBe(false)
      // Staging dir kept
      expect(fs.state.has('/local.shogo-pull-tmp')).toBe(true)
    })

    it('downloadFiles writes directly into localDir without staging', async () => {
      const manifest: ManifestEntry[] = [{ path: 'a.ts', size: 1, lastModified: null, etag: null }]
      const { fetchImpl } = scriptDownload(manifest, { 'a.ts': 'hi' })
      const fs = makeFs()
      const transport = mirror({ apiUrl, apiKey, projectId, localDir: '/local', fetchImpl, fs })
      const stats = await transport.downloadFiles(manifest)
      expect(stats.downloaded).toBe(1)
      expect(new TextDecoder().decode((await fs.readFile('/local/a.ts')))).toBe('hi')
      // No staging dir created on this path.
      expect(fs.state.has('/local.shogo-pull-tmp')).toBe(false)
    })
  })

  describe('uploadAll', () => {
    function scriptUpload() {
      return makeFetch((req) => {
        if (req.url.endsWith('/s3/presign')) {
          const body = JSON.parse(req.body!) as { files: Array<{ path: string; action: string }> }
          return new Response(
            JSON.stringify({
              ok: true,
              urls: body.files.map((f) => ({ path: f.path, action: f.action, url: `https://upload.test/${f.path}` })),
            }),
            { status: 200 },
          )
        }
        if (req.url.includes('/workspace/manifest')) {
          return new Response(JSON.stringify({ ok: true, projectId, files: [], source: 's3', generatedAt: '' }), { status: 200 })
        }
        if (req.url.startsWith('https://upload.test/')) {
          return new Response('', { status: 200 })
        }
        if (req.method === 'DELETE') {
          return new Response('', { status: 200 })
        }
        return new Response('unhandled', { status: 500 })
      })
    }

    it('walks localDir, batches presigns, and PUTs each file', async () => {
      const { fetchImpl, requests } = scriptUpload()
      const fs = makeFs({
        '/local/src/App.tsx': 'app',
        '/local/package.json': '{}',
        '/local/node_modules/lib.js': 'NO',
      })
      const transport = mirror({ apiUrl, apiKey, projectId, localDir: '/local', fetchImpl, fs })
      const stats = await transport.uploadAll()

      expect(stats.uploaded).toBe(2)
      expect(stats.errors).toEqual([])
      const puts = requests.filter((r) => r.method === 'PUT' && r.url.startsWith('https://upload.test/'))
      expect(puts.map((r) => r.url.replace('https://upload.test/', '')).sort()).toEqual([
        'package.json',
        'src/App.tsx',
      ])
      // node_modules is excluded by walkLocal
      expect(puts.every((r) => !r.url.includes('node_modules'))).toBe(true)
    })

    it('deleteRemote: deletes remote files missing locally', async () => {
      const fs = makeFs({ '/local/src/A.tsx': 'a' })
      const { fetchImpl, requests } = makeFetch((req) => {
        if (req.url.includes('/workspace/manifest')) {
          return new Response(
            JSON.stringify({
              ok: true,
              projectId,
              files: [
                { path: 'src/A.tsx', size: 1, lastModified: null, etag: null },
                { path: 'src/old.tsx', size: 1, lastModified: null, etag: null },
              ],
              source: 's3',
              generatedAt: '',
            }),
            { status: 200 },
          )
        }
        if (req.url.endsWith('/s3/presign')) {
          const body = JSON.parse(req.body!) as { files: Array<{ path: string; action: string }> }
          return new Response(
            JSON.stringify({
              ok: true,
              urls: body.files.map((f) => ({ path: f.path, action: f.action, url: `https://up.test/${f.path}` })),
            }),
            { status: 200 },
          )
        }
        if (req.url.startsWith('https://up.test/')) return new Response('', { status: 200 })
        if (req.method === 'DELETE') return new Response('', { status: 200 })
        return new Response('x', { status: 500 })
      })
      const transport = mirror({ apiUrl, apiKey, projectId, localDir: '/local', fetchImpl, fs })
      const stats = await transport.uploadAll({ deleteRemote: true })
      expect(stats.uploaded).toBe(1)
      expect(stats.deleted).toBe(1)
      const deleted = requests.find((r) => r.method === 'DELETE')!
      expect(deleted.url).toBe(`${apiUrl}/api/projects/${projectId}/files/src/old.tsx`)
    })
  })

  describe('uploadFiles', () => {
    it('uploads only the listed paths, honoring include filter', async () => {
      const fs = makeFs({
        '/local/src/A.tsx': 'a',
        '/local/src/B.tsx': 'b',
      })
      const { fetchImpl, requests } = makeFetch((req) => {
        if (req.url.endsWith('/s3/presign')) {
          const body = JSON.parse(req.body!) as { files: Array<{ path: string; action: string }> }
          return new Response(
            JSON.stringify({
              ok: true,
              urls: body.files.map((f) => ({ path: f.path, action: f.action, url: `https://up.test/${f.path}` })),
            }),
            { status: 200 },
          )
        }
        if (req.url.startsWith('https://up.test/')) return new Response('', { status: 200 })
        return new Response('', { status: 500 })
      })
      const transport = mirror({
        apiUrl, apiKey, projectId, localDir: '/local',
        fetchImpl, fs, include: ['src/A.tsx'],
      })
      const stats = await transport.uploadFiles(['src/A.tsx', 'src/B.tsx'])
      expect(stats.uploaded).toBe(1)
      const puts = requests.filter((r) => r.method === 'PUT')
      expect(puts).toHaveLength(1)
      expect(puts[0]!.url).toContain('src/A.tsx')
    })
  })

  describe('deleteRemote', () => {
    it('DELETEs the path and treats 404 as success', async () => {
      const { fetchImpl, requests } = makeFetch(() => new Response('', { status: 404 }))
      const transport = mirror({ apiUrl, apiKey, projectId, localDir: '/local', fetchImpl, fs: makeFs() })
      await transport.deleteRemote('src/missing.ts') // should not throw
      expect(requests[0]?.method).toBe('DELETE')
    })

    it('throws on non-404 error responses', async () => {
      const { fetchImpl } = makeFetch(() => new Response('', { status: 500 }))
      const transport = mirror({ apiUrl, apiKey, projectId, localDir: '/local', fetchImpl, fs: makeFs() })
      await expect(transport.deleteRemote('a.ts')).rejects.toThrow(/HTTP 500/)
    })
  })
})

// ─── getDefaultFs coverage (lines 144-174) ───────────────────────────────────

describe('getDefaultFs (via transport without fs option)', () => {
  it('throws when process.versions.node is not a string (non-Node environment)', async () => {
    const origProcess = (globalThis as any).process
    ;(globalThis as any).process = { versions: {} }
    try {
      const transport = mirror({ apiUrl, apiKey, projectId, localDir: '/tmp/test-no-fs', fetchImpl: () => Promise.resolve(new Response('', { status: 500 })) })
      await expect((transport as any).fs()).rejects.toThrow('no FsAdapter passed')
    } finally {
      ;(globalThis as any).process = origProcess
    }
  })

  it('loads node:fs/promises adapter in Bun and returns a working FsAdapter', async () => {
    const os = await import('node:os')
    const nodePath = await import('node:path')
    const tmpDir = nodePath.join(os.tmpdir(), `cloud-ft-test-${Date.now()}`)
    const { fetchImpl, requests } = makeFetch(() =>
      Response.json({ ok: true, projectId, files: [], source: 's3', generatedAt: new Date().toISOString() }),
    )
    const transport = mirror({
      apiUrl, apiKey, projectId,
      localDir: tmpDir,
      fetchImpl,
      // No fs option — forces getDefaultFs()
    })
    // downloadAll() calls this.fs() first, then listManifest(); empty manifest
    // means no actual file I/O beyond staging dir creation + rename.
    const stats = await transport.downloadAll()
    expect(stats.errors).toHaveLength(0)
    expect(requests[0]?.url).toContain('/workspace/manifest')
    // Sanity: fs() memoises — second call returns the same instance.
    const a = await (transport as any).fs()
    const b = await (transport as any).fs()
    expect(a).toBe(b)
  })

  it('exercises all adapter methods via direct calls on the real node:fs adapter', async () => {
    const os = await import('node:os')
    const nodePath = await import('node:path')
    const base = nodePath.join(os.tmpdir(), `cloud-ft-adapter-${Date.now()}`)
    const transport = mirror({
      apiUrl, apiKey, projectId, localDir: base,
      fetchImpl: () => Promise.resolve(new Response('', { status: 500 })),
    })
    const adapter = await (transport as any).fs() as import('../cloud-file-transport').FsAdapter

    // mkdir
    await adapter.mkdir(base, { recursive: true })

    // writeFile
    const file = `${base}/hello.txt`
    const data = new TextEncoder().encode('hello')
    await adapter.writeFile(file, data)

    // readFile
    const read = await adapter.readFile(file)
    expect(new TextDecoder().decode(read)).toBe('hello')

    // stat
    const s = await adapter.stat(file)
    expect(s.size).toBe(5)
    expect(s.isDirectory()).toBe(false)

    // readdir
    const entries = await adapter.readdir(base, { withFileTypes: true })
    const names = entries.map((e) => e.name)
    expect(names).toContain('hello.txt')
    const fileEntry = entries.find((e) => e.name === 'hello.txt')!
    expect(fileEntry.isFile()).toBe(true)
    expect(fileEntry.isDirectory()).toBe(false)

    // rename
    const file2 = `${base}/world.txt`
    await adapter.rename(file, file2)
    const s2 = await adapter.stat(file2)
    expect(s2.size).toBe(5)

    // unlink
    await adapter.unlink(file2)
    await expect(adapter.stat(file2)).rejects.toThrow()

    // rm
    await adapter.rm(base, { recursive: true, force: true })
    await expect(adapter.stat(base)).rejects.toThrow()
  })
})

// ─── runtime target (the default) ────────────────────────────────────────────
//
// `shogo project push/pull` and `client.projects.push/pull` write to the
// project's own runtime, through the API's agent-proxy — the copy publish, the
// preview and the agent read. The mirror tests above cover the worker/desktop
// path that must stay on `/s3/presign` (SHO-656).

describe('CloudFileTransport runtime target', () => {
  const proxyUrl = (path: string, search = '?scope=project') =>
    `${apiUrl}/api/projects/${projectId}/agent-proxy${path}${search}`

  function runtimeTransport(opts: Partial<CloudFileTransportOptions> & { fetchImpl: typeof fetch }) {
    return new CloudFileTransport({
      apiUrl,
      apiKey,
      projectId,
      localDir: '/local',
      retry: { delayMs: () => 0 },
      ...opts,
    })
  }

  it('defaults to the runtime and reads the manifest from the pod with stats', async () => {
    const { fetchImpl, requests } = makeFetch(() =>
      Response.json({
        files: ['package.json', 'src/App.tsx'],
        entries: [
          { path: 'package.json', size: 12, mtimeMs: 1_700_000_000_000 },
          { path: 'src/App.tsx', size: 3, mtimeMs: 1_700_000_000_500 },
        ],
        truncated: false,
        engine: 'ripgrep',
      }),
    )
    const transport = runtimeTransport({ fetchImpl, fs: makeFs() })

    const files = await transport.listManifest()

    expect(requests[0]?.url).toBe(proxyUrl('/agent/workspace/file-list', '?scope=project&stat=1'))
    expect(requests[0]?.headers?.authorization).toBe(`Bearer ${apiKey}`)
    expect(files).toEqual([
      {
        path: 'package.json',
        size: 12,
        lastModified: new Date(1_700_000_000_000).toISOString(),
        etag: null,
      },
      {
        path: 'src/App.tsx',
        size: 3,
        lastModified: new Date(1_700_000_000_500).toISOString(),
        etag: null,
      },
    ])
  })

  it('uploads raw bytes to the pod and then flushes git', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff])
    const fs = makeFs({ '/local/assets/logo.png': png, '/local/package.json': '{}' })
    const { fetchImpl, requests } = makeFetch((req) => {
      if (req.method === 'PUT') return Response.json({ ok: true, encoding: 'raw' })
      if (req.url.includes('/agent/git-flush')) return Response.json({ ok: true, flushed: true, sha: 'abc1234' })
      return new Response('unhandled', { status: 500 })
    })
    const transport = runtimeTransport({ fetchImpl, fs })

    const stats = await transport.uploadAll()

    expect(stats.uploaded).toBe(2)
    expect(stats.errors).toEqual([])
    const puts = requests.filter((r) => r.method === 'PUT')
    expect(puts.map((r) => r.url).sort()).toEqual([
      proxyUrl('/agent/workspace/files/assets/logo.png'),
      proxyUrl('/agent/workspace/files/package.json'),
    ].sort())
    // Raw, never base64-over-JSON: the proxy streams it and the runtime writes
    // it atomically, so a png survives byte for byte.
    expect(puts.every((r) => r.headers?.['content-type'] === 'application/octet-stream')).toBe(true)
    expect(Array.from(puts.find((r) => r.url.includes('logo.png'))!.raw!)).toEqual(Array.from(png))
    // The push is only durable once the pod has committed and persisted .git.
    const flush = requests.find((r) => r.method === 'POST')
    expect(flush?.url).toBe(proxyUrl('/agent/git-flush'))
  })

  it('downloads through the pod, byte-identical for binary files', async () => {
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 1, 2, 255])
    const { fetchImpl, requests } = makeFetch((req) => {
      if (req.url.includes('/agent/workspace/file-list')) {
        return Response.json({
          entries: [{ path: 'assets/logo.png', size: png.length, mtimeMs: 1_700_000_000_000 }],
          truncated: false,
        })
      }
      if (req.url.includes('/agent/workspace/download/assets/logo.png')) {
        return new Response(png, { status: 200 })
      }
      return new Response('unhandled', { status: 500 })
    })
    const fs = makeFs()
    const transport = runtimeTransport({ fetchImpl, fs })

    const stats = await transport.downloadAll()

    expect(stats.downloaded).toBe(1)
    expect(stats.errors).toEqual([])
    expect(Array.from(await fs.readFile('/local/assets/logo.png'))).toEqual(Array.from(png))
    const download = requests.find((r) => r.url.includes('/agent/workspace/download/'))
    expect(download?.headers?.authorization).toBe(`Bearer ${apiKey}`)
  })

  it('deletes through the pod, and a 404 means it is already gone', async () => {
    const { fetchImpl, requests } = makeFetch(() => new Response('', { status: 404 }))
    const transport = runtimeTransport({ fetchImpl, fs: makeFs() })

    await transport.deleteRemote('src/old.ts')

    expect(requests).toHaveLength(1)
    expect(requests[0]?.method).toBe('DELETE')
    expect(requests[0]?.url).toBe(proxyUrl('/agent/workspace/files/src/old.ts'))
  })

  it('retries a cold-start 503 before using the answer', async () => {
    let calls = 0
    const { fetchImpl, requests } = makeFetch(() => {
      calls += 1
      if (calls === 1) {
        return Response.json(
          { error: { code: 'agent_start_failed', message: 'starting', retryable: true } },
          { status: 503 },
        )
      }
      return Response.json({ files: ['a.ts'], entries: [{ path: 'a.ts', size: 1, mtimeMs: 1 }], truncated: false })
    })
    const transport = runtimeTransport({ fetchImpl, fs: makeFs() })

    const files = await transport.listManifest()

    expect(requests).toHaveLength(2)
    expect(files.map((f) => f.path)).toEqual(['a.ts'])
  })

  it('fails after the configured attempts when the pod never comes up', async () => {
    const { fetchImpl, requests } = makeFetch(() =>
      Response.json(
        { error: { code: 'agent_start_failed', message: 'starting', retryable: true } },
        { status: 503 },
      ),
    )
    const transport = runtimeTransport({
      fetchImpl,
      fs: makeFs(),
      retry: { attempts: 3, delayMs: () => 0 },
    })

    await expect(transport.listManifest()).rejects.toThrow(/manifest_failed: HTTP 503/)
    expect(requests).toHaveLength(3)
  })

  it('refuses --delete-remote when the runtime list is truncated', async () => {
    const fs = makeFs({ '/local/keep.ts': 'k' })
    const { fetchImpl, requests } = makeFetch((req) => {
      if (req.method === 'DELETE') return new Response('', { status: 200 })
      if (req.method === 'PUT') return Response.json({ ok: true })
      if (req.url.includes('/agent/workspace/file-list')) {
        return Response.json({
          entries: [
            { path: 'keep.ts', size: 1, mtimeMs: 1 },
            { path: 'gone.ts', size: 1, mtimeMs: 1 },
          ],
          truncated: true,
        })
      }
      return new Response('unhandled', { status: 500 })
    })
    const transport = runtimeTransport({ fetchImpl, fs })

    const stats = await transport.uploadAll({ deleteRemote: true })

    expect(stats.uploaded).toBe(1)
    expect(stats.deleted).toBe(0)
    expect(requests.some((r) => r.method === 'DELETE')).toBe(false)
    expect(stats.errors.some((e) => /truncated/.test(e.message))).toBe(true)
  })

  it('never uploads or deletes the runtime-owned .shogo/ state', async () => {
    const fs = makeFs({ '/local/app.ts': 'a', '/local/.shogo/dev.db': 'DB' })
    const { fetchImpl, requests } = makeFetch((req) => {
      if (req.method === 'PUT') return Response.json({ ok: true })
      if (req.method === 'POST') return Response.json({ ok: true, flushed: true })
      if (req.method === 'DELETE') return new Response('', { status: 200 })
      if (req.url.includes('/agent/workspace/file-list')) {
        return Response.json({
          entries: [
            { path: 'app.ts', size: 1, mtimeMs: 1 },
            { path: '.shogo/dev.db', size: 2, mtimeMs: 1 },
            { path: '.shogo/plans/only-on-the-pod.md', size: 4, mtimeMs: 1 },
          ],
          truncated: false,
        })
      }
      return new Response('unhandled', { status: 500 })
    })
    const transport = runtimeTransport({ fetchImpl, fs })

    const stats = await transport.uploadAll({ deleteRemote: true })

    expect(requests.filter((r) => r.method === 'PUT').map((r) => r.url)).toEqual([
      proxyUrl('/agent/workspace/files/app.ts'),
    ])
    expect(requests.filter((r) => r.method === 'DELETE')).toEqual([])
    expect(stats.deleted).toBe(0)
  })

  it('never uploads or deletes the machine-state files the pod writes', async () => {
    // Shape taken from a real metal pod (Shogo Bench, 2026-12-01): its file
    // list carried `.tech-stack` alongside the pushed source, so a
    // `--delete-remote` diff over the whole tree would have removed the
    // runtime's own stack marker.
    const runtimeOwned = [
      '.tech-stack',
      '.shogo-pool-assignment',
      'chat-files/screenshot.png',
      'prisma/dev.db',
      'dist.staging/index.html',
      'dist.publish.staging/index.html',
    ]
    const fs = makeFs({
      '/local/app.ts': 'a',
      '/local/.tech-stack': 'astro',
      '/local/chat-files/screenshot.png': 'PNG',
    })
    const { fetchImpl, requests } = makeFetch((req) => {
      if (req.method === 'PUT') return Response.json({ ok: true })
      if (req.method === 'POST') return Response.json({ ok: true, flushed: true })
      if (req.method === 'DELETE') return new Response('', { status: 200 })
      if (req.url.includes('/agent/workspace/file-list')) {
        return Response.json({
          entries: [
            { path: 'app.ts', size: 1, mtimeMs: 1 },
            ...runtimeOwned.map((path) => ({ path, size: 2, mtimeMs: 1 })),
          ],
          truncated: false,
        })
      }
      return new Response('unhandled', { status: 500 })
    })
    const transport = runtimeTransport({ fetchImpl, fs })

    const stats = await transport.uploadAll({ deleteRemote: true })

    expect(requests.filter((r) => r.method === 'PUT').map((r) => r.url)).toEqual([
      proxyUrl('/agent/workspace/files/app.ts'),
    ])
    expect(requests.filter((r) => r.method === 'DELETE')).toEqual([])
    expect(stats.uploaded).toBe(1)
    expect(stats.deleted).toBe(0)
  })

  it('reports a failed git-flush in the stats instead of swallowing it', async () => {
    const fs = makeFs({ '/local/app.ts': 'a' })
    const { fetchImpl } = makeFetch((req) => {
      if (req.method === 'PUT') return Response.json({ ok: true })
      if (req.url.includes('/agent/git-flush')) {
        return Response.json({ ok: false, error: 'could not persist repo' }, { status: 500 })
      }
      return new Response('unhandled', { status: 500 })
    })
    const transport = runtimeTransport({ fetchImpl, fs })

    const stats = await transport.uploadAll()

    expect(stats.uploaded).toBe(1)
    expect(stats.errors).toHaveLength(1)
    expect(stats.errors[0]?.path).toBe('(git-flush)')
    expect(stats.errors[0]?.message).toMatch(/could not persist them to git/)
  })

  it('does not flush git when nothing changed on the pod', async () => {
    const { fetchImpl, requests } = makeFetch(() => new Response('unhandled', { status: 500 }))
    const transport = runtimeTransport({ fetchImpl, fs: makeFs() })

    const stats = await transport.uploadAll()

    expect(stats.uploaded).toBe(0)
    expect(requests).toEqual([])
  })
})

// ─── push → pod → pull round-trip on a real filesystem ───────────────────────
//
// The acceptance case behind SHO-656 is "push the site, publish it, the pod has
// the files". This drives the real `node:fs` adapter against a fake runtime that
// stores bytes in a Map, so a binary survives both directions untouched.

describe('CloudFileTransport push → pod → pull round-trip', () => {
  it('lands a binary file on the runtime and pulls it back byte-identical', async () => {
    const os = await import('node:os')
    const nodePath = await import('node:path')
    const { createHash } = await import('node:crypto')
    const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import('node:fs')

    const sha = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')
    // A >5 MB payload with a non-trivial byte distribution, plus the real
    // symptom of the bug: a `package.json`, so a build has something to run.
    const big = new Uint8Array(5 * 1024 * 1024 + 7)
    for (let i = 0; i < big.length; i++) big[i] = (i * 31 + 7) % 256
    const woff2 = new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0, 1, 2, 3, 0xfe, 0xff])

    const pod = new Map<string, Uint8Array>()
    pod.set('package.json', new TextEncoder().encode('{"name":"bench"}'))
    const { fetchImpl } = makeFetch((req) => {
      const url = new URL(req.url)
      if (url.pathname.endsWith('/agent/workspace/file-list')) {
        return Response.json({
          entries: [...pod.entries()].map(([path, bytes]) => ({ path, size: bytes.length, mtimeMs: 1_700_000_000_000 })),
          truncated: false,
        })
      }
      if (url.pathname.includes('/agent/workspace/files/')) {
        const path = decodeURIComponent(url.pathname.split('/agent/workspace/files/')[1]!)
        if (req.method === 'PUT') {
          pod.set(path, req.raw!)
          return Response.json({ ok: true, path, bytes: req.raw?.length ?? 0, encoding: 'raw' })
        }
        if (req.method === 'DELETE') {
          if (!pod.delete(path)) return new Response('', { status: 404 })
          return Response.json({ ok: true, deleted: path })
        }
      }
      if (url.pathname.includes('/agent/workspace/download/')) {
        const path = decodeURIComponent(url.pathname.split('/agent/workspace/download/')[1]!)
        const bytes = pod.get(path)
        return bytes ? new Response(bytes, { status: 200 }) : new Response('', { status: 404 })
      }
      if (url.pathname.endsWith('/agent/git-flush')) return Response.json({ ok: true, flushed: true })
      return new Response('unhandled', { status: 500 })
    })

    const base = mkdtempSync(nodePath.join(os.tmpdir(), 'sho656-roundtrip-'))
    const source = nodePath.join(base, 'source')
    const pulled = nodePath.join(base, 'pulled')
    try {
      mkdirSync(nodePath.join(source, 'public', 'fonts'), { recursive: true })
      writeFileSync(nodePath.join(source, 'package.json'), '{"name":"bench"}')
      writeFileSync(nodePath.join(source, 'public', 'fonts', 'inter.woff2'), woff2)
      writeFileSync(nodePath.join(source, 'public', 'hero.png'), big)

      const push = new CloudFileTransport({
        apiUrl, apiKey, projectId,
        localDir: source,
        fetchImpl,
        retry: { delayMs: () => 0 },
      })
      const stats = await push.uploadAll()

      expect(stats.errors).toEqual([])
      expect(stats.uploaded).toBe(3)
      expect(pod.has('public/hero.png')).toBe(true)
      expect(pod.get('public/hero.png')!.length).toBe(big.length)

      // Pull into an empty directory and compare the bytes.
      mkdirSync(pulled, { recursive: true })
      const pull = new CloudFileTransport({
        apiUrl, apiKey, projectId,
        localDir: pulled,
        fetchImpl,
        retry: { delayMs: () => 0 },
      })
      const pulledStats = await pull.downloadAll()

      expect(pulledStats.errors).toEqual([])
      expect(pulledStats.downloaded).toBe(3)
      expect(sha(readFileSync(nodePath.join(pulled, 'public', 'hero.png')))).toBe(sha(big))
      expect(sha(readFileSync(nodePath.join(pulled, 'public', 'fonts', 'inter.woff2')))).toBe(sha(woff2))
      expect(readFileSync(nodePath.join(pulled, 'package.json'), 'utf-8')).toBe('{"name":"bench"}')
    } finally {
      rmSync(base, { recursive: true, force: true })
    }
  })
})
