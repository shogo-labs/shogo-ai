// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-656 — the workspace manifest, and the delete behind it, must come from
 * the project's runtime, not the per-file S3 mirror no cloud runtime reads.
 */

import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import {
  deleteRuntimeWorkspaceFile,
  fetchRuntimeWorkspaceFiles,
  runtimeWorkspaceManifest,
  type RuntimeCallResult,
} from '../lib/project-runtime-files'
import type { AgentProxyResolverDeps } from '../lib/agent-proxy-resolver'

const realFetch = globalThis.fetch
const workspaceId = 'ws-1'
const projectId = 'proj-1'

interface Call {
  url: string
  method: string
  token: string | null
}

let calls: Call[] = []

/** A project that resolves to a cloud pod (no instance pin). */
const podDeps: AgentProxyResolverDeps = {
  loadProject: async () => ({
    workspaceId,
    preferredInstanceId: null,
    preferredInstancePolicy: 'pinned',
  }),
  resolver: async () => ({ url: 'http://pod.test' }) as any,
  isKubernetes: () => true,
}

function stubFetch(handler: (call: Call) => Response) {
  globalThis.fetch = (async (input: any, init?: RequestInit) => {
    const url = String(typeof input === 'string' ? input : input.url)
    const call: Call = {
      url,
      method: init?.method ?? 'GET',
      token: new Headers(init?.headers).get('x-runtime-token'),
    }
    calls.push(call)
    return handler(call)
  }) as typeof fetch
}

function expectOk<T>(result: RuntimeCallResult<T>): T {
  if (!result.ok) throw new Error(`expected ok, got ${result.code}: ${result.message}`)
  return result.value
}

beforeAll(() => {
  calls = []
})

afterEach(() => {
  calls = []
  globalThis.fetch = realFetch
})

afterAll(() => {
  globalThis.fetch = realFetch
})

describe('fetchRuntimeWorkspaceFiles', () => {
  test('asks the pod for its project-scoped file list with stats', async () => {
    stubFetch(() =>
      Response.json({
        files: ['package.json'],
        entries: [
          { path: 'package.json', size: 17, mtimeMs: 1_700_000_000_000 },
          { path: 'public/hero.png', size: 2048, mtimeMs: 1_700_000_000_500 },
        ],
        truncated: false,
        engine: 'ripgrep',
      }),
    )

    const listed = expectOk(await fetchRuntimeWorkspaceFiles(projectId, workspaceId, podDeps))

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe('http://pod.test/agent/workspace/file-list?scope=project&stat=1')
    expect(calls[0]!.token).toMatch(/^wrt_v1_/)
    expect(listed.files).toEqual([
      { path: 'package.json', size: 17, mtimeMs: 1_700_000_000_000 },
      { path: 'public/hero.png', size: 2048, mtimeMs: 1_700_000_000_500 },
    ])
    expect(listed.truncated).toBe(false)
  })

  test('accepts an older runtime that answers with paths only', async () => {
    stubFetch(() => Response.json({ files: ['a.ts', 'b.ts'], truncated: false, engine: 'js' }))
    const listed = expectOk(await fetchRuntimeWorkspaceFiles(projectId, workspaceId, podDeps))
    expect(listed.files.map((f) => f.path)).toEqual(['a.ts', 'b.ts'])
    expect(listed.files.every((f) => f.size === 0)).toBe(true)
  })

  test('a paired-machine project says so instead of answering from the mirror', async () => {
    const tunnelDeps: AgentProxyResolverDeps = {
      loadProject: async () => ({
        workspaceId,
        preferredInstanceId: 'inst-1',
        preferredInstancePolicy: 'pinned',
      }),
      isTunnelOnline: async () => true,
      resolver: async () => {
        throw new Error('should not reach the cloud resolver')
      },
      isKubernetes: () => true,
    }

    const result = await fetchRuntimeWorkspaceFiles(projectId, workspaceId, tunnelDeps)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(501)
      expect(result.code).toBe('runtime_files_unavailable')
    }
    expect(calls).toHaveLength(0)
  })

  test('passes a resolver failure through instead of inventing a listing', async () => {
    const failing: AgentProxyResolverDeps = {
      loadProject: async () => null,
      resolver: async () => {
        throw new Error('pod would not start')
      },
      isKubernetes: () => true,
    }

    const result = await fetchRuntimeWorkspaceFiles(projectId, workspaceId, failing)

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(502)
      expect(result.code).toBe('proxy_error')
    }
  })

  test('a runtime error is an error, not an empty manifest', async () => {
    stubFetch(() => new Response('nope', { status: 500 }))
    const result = await fetchRuntimeWorkspaceFiles(projectId, workspaceId, podDeps)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('runtime_file_list_failed')
  })

  test('an unreachable runtime reports the failure', async () => {
    globalThis.fetch = (async () => {
      throw new Error('ECONNREFUSED')
    }) as unknown as typeof fetch
    const result = await fetchRuntimeWorkspaceFiles(projectId, workspaceId, podDeps)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.status).toBe(503)
      expect(result.code).toBe('runtime_unreachable')
    }
  })
})

describe('runtimeWorkspaceManifest', () => {
  test('keeps the mirror manifest shape, filters deps and sensitive paths, and reports truncation', async () => {
    stubFetch(() =>
      Response.json({
        entries: [
          { path: 'package.json', size: 17, mtimeMs: 1_700_000_000_000 },
          { path: 'src/App.tsx', size: 9, mtimeMs: 1_700_000_000_000 },
          { path: 'node_modules/lib/index.js', size: 1, mtimeMs: 1_700_000_000_000 },
          { path: 'dist/index.html', size: 1, mtimeMs: 1_700_000_000_000 },
          { path: '.env.production', size: 1, mtimeMs: 1_700_000_000_000 },
          { path: 'certs/server.pem', size: 1, mtimeMs: 1_700_000_000_000 },
        ],
        // The pod only reported the first chunk of its tree.
        truncated: true,
      }),
    )

    const manifest = expectOk(await runtimeWorkspaceManifest(projectId, workspaceId, podDeps))

    expect(manifest.files).toEqual([
      {
        path: 'package.json',
        size: 17,
        lastModified: new Date(1_700_000_000_000).toISOString(),
        etag: null,
      },
      {
        path: 'src/App.tsx',
        size: 9,
        lastModified: new Date(1_700_000_000_000).toISOString(),
        etag: null,
      },
    ])
    // Callers doing a delete diff depend on this being honest.
    expect(manifest.truncated).toBe(true)
  })
})

describe('deleteRuntimeWorkspaceFile', () => {
  test('deletes through the pod in the project path space', async () => {
    stubFetch(() => Response.json({ ok: true, deleted: 'src/old.ts' }))

    const result = expectOk(
      await deleteRuntimeWorkspaceFile(projectId, workspaceId, 'src/old.ts', podDeps),
    )

    expect(result.deleted).toBe(true)
    expect(calls[0]!.method).toBe('DELETE')
    expect(calls[0]!.url).toBe('http://pod.test/agent/workspace/files/src/old.ts?scope=project')
  })

  test('a 404 means it is already gone, not a failure', async () => {
    stubFetch(() => new Response('', { status: 404 }))
    const result = expectOk(
      await deleteRuntimeWorkspaceFile(projectId, workspaceId, 'gone.ts', podDeps),
    )
    expect(result.deleted).toBe(false)
  })
})
