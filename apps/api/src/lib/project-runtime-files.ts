// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The project's own workspace files, read from the runtime that serves them.
 *
 * The runtime is the source of truth for a project's content: it is what
 * publish builds from (`static-build.ts`), what the preview serves and what
 * the agent edits. The per-file S3 mirror (`shogo-workspaces/<id>/…`) is
 * written by the legacy upload path but **no cloud runtime hydrates from it**
 * — metal pods are restored by the host, knative pods from the Layer-2
 * project archive — so a listing taken from the mirror describes files the
 * pod has never seen (SHO-656).
 *
 * These helpers resolve the runtime exactly like the agent-proxy route does
 * (same resolver, same runtime token, so a suspended pod is started on the
 * way in) and speak to its `/agent/workspace/*` routes with
 * `?scope=project` — the project's own path space.
 */

import { resolveAgentProxyPodUrl, type AgentProxyResolverDeps } from './agent-proxy-resolver'
import { deriveProjectRuntimeToken } from './project-runtime-token'
import { EXCLUDED_DIRS, isSensitivePath } from '../routes/files'

/** A file as the runtime reports it. */
export interface RuntimeWorkspaceFile {
  path: string
  size: number
  /** Epoch ms; 0 when the runtime answered without stats (an older build). */
  mtimeMs: number
}

export type RuntimeCallResult<T> =
  | { ok: true; value: T }
  | { ok: false; status: 403 | 502 | 503 | 501; code: string; message: string }

/** Cold starts take a while; the resolver has usually booted the pod already. */
const RUNTIME_TIMEOUT_MS = 120_000

interface ResolvedRuntime {
  url: string
  token: string
  /** The runtime identity behind `url`, when the resolver knows it (SHO-699). */
  runtimeKey?: string
}

async function resolveRuntime(
  projectId: string,
  workspaceId: string | null,
  deps: AgentProxyResolverDeps,
): Promise<RuntimeCallResult<ResolvedRuntime>> {
  const resolution = await resolveAgentProxyPodUrl(projectId, deps)
  if (!resolution.ok) {
    return {
      ok: false,
      status: resolution.status,
      code: resolution.body.error.code,
      message: resolution.body.error.message,
    }
  }
  if (resolution.kind !== 'pod') {
    // A paired-machine project's files live on that machine and are only
    // reachable through the tunnel relay, which needs the request context
    // this helper does not have. Say so instead of answering from the mirror.
    return {
      ok: false,
      status: 501,
      code: 'runtime_files_unavailable',
      message:
        'This project runs on a paired machine; its workspace files are only reachable through that machine.',
    }
  }
  try {
    const token = await deriveProjectRuntimeToken(projectId, { workspaceId })
    return {
      ok: true,
      value: { url: resolution.url.replace(/\/+$/, ''), token, runtimeKey: resolution.runtimeKey },
    }
  } catch (err: any) {
    return {
      ok: false,
      status: 503,
      code: 'runtime_token_failed',
      message: err?.message ?? 'Could not derive the runtime token',
    }
  }
}

async function callRuntime(
  projectId: string,
  workspaceId: string | null,
  path: string,
  init: RequestInit,
  deps: AgentProxyResolverDeps,
): Promise<RuntimeCallResult<Response>> {
  const target = await resolveRuntime(projectId, workspaceId, deps)
  if (!target.ok) return target
  try {
    const { runtimeFetch } = await import('./runtime-fetch')
    const res = await runtimeFetch({
      logTag: 'project-runtime-files',
      runtimeKey: target.value.runtimeKey ?? null,
      init: {
        ...init,
        headers: { 'x-runtime-token': target.value.token, ...(init.headers as Record<string, string>) },
        signal: AbortSignal.timeout(RUNTIME_TIMEOUT_MS),
      },
      resolve: async () => `${target.value.url}${path}`,
    })
    return { ok: true, value: res }
  } catch (err: any) {
    if (err?.name === 'RuntimeMisroutedError') {
      return {
        ok: false,
        status: 503,
        code: 'runtime_misrouted',
        message: 'The project runtime that answered was not this project\'s; retry shortly',
      }
    }
    return {
      ok: false,
      status: 503,
      code: 'runtime_unreachable',
      message: err?.message ?? 'The project runtime is unreachable',
    }
  }
}

/**
 * Every file in the project's workspace, as the runtime sees it, plus whether
 * the runtime had to truncate the list. The runtime's own index is rooted at
 * the project scope and already hides `.git/`, `node_modules/`, build output
 * and other runtime-owned directories.
 */
export async function fetchRuntimeWorkspaceFiles(
  projectId: string,
  workspaceId: string | null,
  deps: AgentProxyResolverDeps = {},
): Promise<RuntimeCallResult<{ files: RuntimeWorkspaceFile[]; truncated: boolean }>> {
  const res = await callRuntime(
    projectId,
    workspaceId,
    '/agent/workspace/file-list?scope=project&stat=1',
    { method: 'GET' },
    deps,
  )
  if (!res.ok) return res
  if (!res.value.ok) {
    return {
      ok: false,
      status: 503,
      code: 'runtime_file_list_failed',
      message: `The project runtime answered HTTP ${res.value.status} for its file list`,
    }
  }
  let body: {
    files?: string[]
    entries?: Array<{ path: string; size?: number; mtimeMs?: number }>
    truncated?: boolean
  }
  try {
    body = (await res.value.json()) as typeof body
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'runtime_file_list_failed',
      message: 'The project runtime returned an unreadable file list',
    }
  }
  // An older runtime answers with `files` only.
  const files: RuntimeWorkspaceFile[] = body.entries
    ? body.entries.map((e) => ({ path: e.path, size: e.size ?? 0, mtimeMs: e.mtimeMs ?? 0 }))
    : (body.files ?? []).map((path) => ({ path, size: 0, mtimeMs: 0 }))
  return { ok: true, value: { files, truncated: body.truncated === true } }
}

/**
 * The `GET /projects/:id/workspace/manifest` payload, taken from the runtime:
 * the files a cloud build, preview and agent actually see, with the same
 * dependency-dir and sensitive-path filters the mirror listing has always
 * applied. `truncated` is passed through — a caller doing a delete diff must
 * know the list is partial.
 */
export async function runtimeWorkspaceManifest(
  projectId: string,
  workspaceId: string | null,
  deps: AgentProxyResolverDeps = {},
): Promise<
  RuntimeCallResult<{
    files: Array<{ path: string; size: number; lastModified: string | null; etag: string | null }>
    truncated: boolean
  }>
> {
  const listed = await fetchRuntimeWorkspaceFiles(projectId, workspaceId, deps)
  if (!listed.ok) return listed
  const files = listed.value.files
    .filter((file) => !file.path.split('/').some((part) => EXCLUDED_DIRS.has(part)))
    .filter((file) => !isSensitivePath(file.path))
    .map((file) => ({
      path: file.path,
      size: file.size,
      lastModified: file.mtimeMs > 0 ? new Date(file.mtimeMs).toISOString() : null,
      etag: null as string | null,
    }))
  return { ok: true, value: { files, truncated: listed.value.truncated } }
}

/** Delete one file from the runtime's workspace. A 404 means it is already gone. */
export async function deleteRuntimeWorkspaceFile(
  projectId: string,
  workspaceId: string | null,
  filePath: string,
  deps: AgentProxyResolverDeps = {},
): Promise<RuntimeCallResult<{ deleted: boolean }>> {
  const encoded = filePath.split('/').map(encodeURIComponent).join('/')
  const res = await callRuntime(
    projectId,
    workspaceId,
    `/agent/workspace/files/${encoded}?scope=project`,
    { method: 'DELETE' },
    deps,
  )
  if (!res.ok) return res
  if (res.value.status === 404) return { ok: true, value: { deleted: false } }
  if (!res.value.ok) {
    return {
      ok: false,
      status: 503,
      code: 'runtime_delete_failed',
      message: `The project runtime answered HTTP ${res.value.status} deleting ${filePath}`,
    }
  }
  return { ok: true, value: { deleted: true } }
}
