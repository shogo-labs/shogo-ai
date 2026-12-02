// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Workspace file API: tree, read, write, delete, mkdir and download.
 *
 * Two path spaces:
 *
 *   - default         — relative to `WORKSPACE_DIR`. On a workspace runtime
 *                       that is the merged root (Shogo scaffolding plus one
 *                       link per mounted project / linked folder). Used by the
 *                       agent-files panel, chat downloads and canvas.
 *   - `?scope=project` — relative to the runtime's own project (see
 *                       `projectScopeRoot`). Used by the IDE, whose tree,
 *                       editor paths and Source Control all live in the
 *                       project's path space.
 *
 * Mounted by `server.ts`; a factory (like `runtime-lsp-routes.ts`) so the
 * handlers can be exercised against a real directory without booting the
 * side-effectful server module.
 */

import { Hono } from 'hono'
import {
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { rename, rm } from 'fs/promises'
import { dirname, extname, join, relative, resolve } from 'path'
import { Readable, Transform } from 'stream'
import { pipeline } from 'stream/promises'
import * as nodePath from 'node:path'
import { fileRangeResponse } from '@shogo/shared-runtime'
import { isBinaryBuffer, isBinaryFilePath } from '@shogo-ai/sdk/file-types'
import { isWithinRoot, type PathApi } from './path-boundary'
import {
  walkFilesTree,
  WORKSPACE_TREE_HIDDEN_DIRS,
  WORKSPACE_TREE_HIDDEN_FILES,
  WORKSPACE_TREE_LAZY_DIRS,
} from './fs-tree-walker'
import type { CanvasEvent } from './canvas-file-watcher'
import { grepWorkspace, GrepError, listWorkspaceFiles, type GrepRequest } from './workspace-grep'
import {
  buildWorkspacePreview,
  canPreviewImage,
  clampPreviewWidth,
} from './workspace-image-preview'

/**
 * Resolve `subPath` under `root`, or null if it escapes. `isWithinRoot` is
 * separator- and case-aware; a bare `startsWith(root)` accepts a sibling such
 * as `<root>-evil` and is case-sensitive on Windows.
 *
 * `api` is the path module to resolve with — the platform's by default, so a
 * test can hand in `path.win32` and prove a `C:/…` path resolves as absolute
 * and in-root on a machine that is not Windows (SHO-630).
 */
export function resolveWithinRoot(
  root: string,
  subPath: string,
  api: PathApi = nodePath,
): string | null {
  const base = api.resolve(root)
  const resolved = api.resolve(base, subPath)
  return isWithinRoot(base, resolved, api) ? resolved : null
}

/**
 * RFC 7232 weak comparison of an `If-None-Match` header against our weak
 * ETag. The header may carry a comma-separated list (browsers and proxies
 * re-send whatever we last returned), so compare each entry with the `W/`
 * prefix stripped, plus the `*` wildcard.
 */
export function ifNoneMatchMatches(
  header: string | undefined,
  etag: string,
): boolean {
  if (!header) return false
  const normalize = (value: string): string => value.trim().replace(/^W\//, '')
  const target = normalize(etag)
  return header
    .split(',')
    .map((part) => normalize(part))
    .some((candidate) => candidate === '*' || candidate === target)
}

/**
 * The project's content root: `<workspaceDir>/<anchorId>` on a workspace
 * runtime (a folder-linked project's own folder, or `workspaces/<id>` for a
 * managed one), `workspaceDir` itself on a single-project runtime or before
 * the anchor mount exists.
 */
export function projectScopeRoot(workspaceDir: string, anchorId: string | undefined): string {
  if (anchorId) {
    const anchorDir = join(workspaceDir, anchorId)
    if (existsSync(anchorDir)) return anchorDir
  }
  return workspaceDir
}

/** POSIX path of `absPath` relative to `workspaceDir` — the canvas watcher's event path space. */
export function workspaceRelativePath(workspaceDir: string, absPath: string): string {
  return relative(resolve(workspaceDir), absPath).split('\\').join('/')
}

/**
 * Map a merged-root watcher event into the path space rooted at `scopePrefix`
 * (a `workspaceRelativePath` of the scope root; '' = no scoping). File events
 * outside the scope return null.
 */
export function scopeCanvasEvent(event: CanvasEvent, scopePrefix: string): CanvasEvent | null {
  if (!scopePrefix || (event.type !== 'file.changed' && event.type !== 'file.deleted')) return event
  if (!event.path.startsWith(`${scopePrefix}/`)) return null
  return { ...event, path: event.path.slice(scopePrefix.length + 1) }
}

function isDirectoryPath(absPath: string): boolean {
  try {
    return statSync(absPath).isDirectory()
  } catch {
    return false
  }
}

const DOWNLOAD_MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.pdf': 'application/pdf',
  '.json': 'application/json',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.css': 'text/css',
  '.js': 'application/javascript',
}

export interface WorkspaceFileRoutesConfig {
  workspaceDir: string
  /** The agent-files area (`<workspaceDir>/files`), fallback for unscoped reads and unscoped mkdir. */
  filesDir: string
  /** Root for `?scope=project` requests. */
  getProjectRoot: () => string
  /** Paths are `workspaceRelativePath`s, whatever scope the request used. */
  onFileWritten?: (workspaceRelative: string, absolutePath: string) => void
  onFileDeleted?: (workspaceRelative: string) => void
}

export function workspaceFileRoutes(config: WorkspaceFileRoutesConfig) {
  const { workspaceDir, filesDir, getProjectRoot } = config
  const app = new Hono()

  const requestRoot = (c: { req: { query(name: string): string | undefined } }) =>
    c.req.query('scope') === 'project'
      ? { root: getProjectRoot(), scoped: true }
      : { root: workspaceDir, scoped: false }

  // Recursive file tree for the file browser UI.
  //
  // Without `?path=`, walks from the root. With `?path=<rel>`, walks just
  // that subtree — used by the IDE to lazy-load `node_modules/`, `dist/`,
  // and friends only when the user expands them. The same three exclusion
  // sets apply at every depth, so a `node_modules/foo/node_modules` nested
  // dep still comes back as a `lazy: true` entry rather than recursing.
  app.get('/agent/workspace/tree', async (c) => {
    const subPath = c.req.query('path') ?? ''
    const rootResolved = resolve(requestRoot(c).root)
    let startDir = rootResolved
    if (subPath) {
      const resolved = resolveWithinRoot(rootResolved, subPath)
      if (!resolved) return c.json({ error: 'Path outside workspace' }, 400)
      if (!existsSync(resolved)) return c.json({ error: 'Path not found' }, 404)
      if (!statSync(resolved).isDirectory()) {
        return c.json({ error: 'Path is not a directory' }, 400)
      }
      startDir = resolved
    }
    // `eagerDepth: 1` keeps first-paint cheap on big repos — the walker
    // returns the requested dir's children plus one level of descent, with
    // anything deeper marked `lazy: true`. The IDE fetches deeper subtrees
    // on demand by hitting this same route with `?path=…`. See
    // `apps/mobile/components/project/panels/ide/workspace/desktopFs.ts`
    // and `sdkFs.ts` for the IDE-side handling.
    // `signal: c.req.raw.signal` wires Hono's per-request abort straight
    // into the walker, so a superseded request stops reading directories.
    const tree = await walkFilesTree(startDir, rootResolved, {
      hiddenDirs: WORKSPACE_TREE_HIDDEN_DIRS,
      lazyDirs: WORKSPACE_TREE_LAZY_DIRS,
      hiddenFiles: WORKSPACE_TREE_HIDDEN_FILES,
      eagerDepth: 1,
      signal: c.req.raw.signal,
    })
    return c.json({ tree })
  })

  // Read a file. Text files come back as `content` (utf-8 string); binary
  // files come back as `contentBase64` (base64-encoded raw bytes) — see
  // `isBinaryFilePath` (canonical extension list in
  // `@shogo-ai/core/file-types`). Callers must branch on the `encoding`
  // field; the SDK's `readFile()` does this for you and throws if asked to
  // text-read a binary file.
  app.get('/agent/workspace/files/*', (c) => {
    const subPath = c.req.path.replace('/agent/workspace/files/', '')
    if (!subPath) return c.json({ error: 'Path required' }, 400)

    const { root, scoped } = requestRoot(c)
    const resolved = resolveWithinRoot(root, subPath)
    if (!resolved) return c.json({ error: 'Path outside workspace' }, 400)

    let target = resolved
    if (!existsSync(resolved)) {
      // The `files/` fallback belongs to the agent-files panel's path space.
      const fallback = scoped ? null : resolveWithinRoot(filesDir, subPath)
      if (!fallback || !existsSync(fallback)) {
        return c.json({ error: 'File not found' }, 404)
      }
      target = fallback
    }
    if (isDirectoryPath(target)) return c.json({ error: 'Path is a directory' }, 400)

    // Conditional reads: the IDE re-reads the active file and must be able to
    // ask "still this version?" for the price of a stat. Weak ETag = mtime+size,
    // which is enough to make an unchanged file a bodiless 304.
    const stat = statSync(target)
    const etag = `W/"${Math.floor(stat.mtimeMs)}-${stat.size}"`
    const ifNoneMatch = c.req.header('if-none-match')
    if (ifNoneMatchMatches(ifNoneMatch, etag)) {
      return c.body(null, 304, { ETag: etag })
    }

    const buf = readFileSync(target)
    if (isBinaryFilePath(target) || isBinaryBuffer(buf)) {
      return c.json({
        path: subPath,
        contentBase64: buf.toString('base64'),
        encoding: 'base64',
        bytes: buf.length,
      }, 200, { ETag: etag })
    }

    const content = buf.toString('utf-8')
    return c.json(
      { path: subPath, content, encoding: 'utf-8', bytes: Buffer.byteLength(content, 'utf-8') },
      200,
      { ETag: etag },
    )
  })

  // Write/create a file. Accepts either:
  //   { content: "<utf-8 string>" }                — text files
  //   { contentBase64: "<base64-encoded bytes>" } — binary files
  // or a raw body (`content-type` other than JSON), which is streamed straight
  // to disk — the IDE's large-drop path, so the browser never base64-encodes a
  // 600 MB file through JSON (SHO-627).
  //
  // Refuses utf-8 `content` for any path that `isBinaryFilePath` flags, so a
  // read-as-utf-8 / write-as-utf-8 round-trip can't corrupt binary files —
  // callers MUST send `contentBase64` for those.
  app.put('/agent/workspace/files/*', async (c) => {
    const subPath = c.req.path.replace('/agent/workspace/files/', '')
    if (!subPath) return c.json({ error: 'Path required' }, 400)

    const resolved = resolveWithinRoot(requestRoot(c).root, subPath)
    if (!resolved) return c.json({ error: 'Path outside workspace' }, 400)
    if (isDirectoryPath(resolved)) return c.json({ error: 'Path is a directory' }, 400)
    const eventPath = workspaceRelativePath(workspaceDir, resolved)

    mkdirSync(dirname(resolved), { recursive: true })

    const contentType = (c.req.header('content-type') ?? '').toLowerCase()
    if (!contentType.includes('application/json')) {
      const body = c.req.raw.body
      if (!body) return c.json({ error: 'Request body is empty' }, 400)
      const tmp = `${resolved}.shogo-write-${process.pid}-${Date.now()}`
      let written = 0
      const counter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          written += chunk.length
          callback(null, chunk)
        },
      })
      try {
        await pipeline(Readable.fromWeb(body as any), counter, createWriteStream(tmp))
        await rename(tmp, resolved)
      } catch (err) {
        await rm(tmp, { force: true }).catch(() => { /* best effort */ })
        return c.json(
          { error: err instanceof Error ? err.message : 'Could not write the file' },
          500,
        )
      }
      config.onFileWritten?.(eventPath, resolved)
      return c.json({ ok: true, path: subPath, bytes: written, encoding: 'raw' })
    }

    const body = (await c.req.json()) as { content?: unknown; contentBase64?: unknown }
    mkdirSync(dirname(resolved), { recursive: true })

    if (typeof body.contentBase64 === 'string') {
      let buf: Buffer
      try {
        buf = Buffer.from(body.contentBase64, 'base64')
      } catch {
        return c.json({ error: 'Invalid base64 in contentBase64' }, 400)
      }
      writeFileSync(resolved, buf)
      config.onFileWritten?.(eventPath, resolved)
      return c.json({
        ok: true,
        path: subPath,
        bytes: buf.length,
        encoding: 'base64',
      })
    }

    if (typeof body.content !== 'string') {
      return c.json(
        { error: 'Missing content (utf-8 string) or contentBase64' },
        400,
      )
    }

    const existingBytes = existsSync(resolved) ? readFileSync(resolved) : null
    if (isBinaryFilePath(resolved) || (existingBytes && isBinaryBuffer(existingBytes))) {
      return c.json(
        {
          error:
            'Refusing to write a binary file path with utf-8 string content — use contentBase64 to avoid corruption',
          path: subPath,
        },
        400,
      )
    }

    writeFileSync(resolved, body.content, 'utf-8')
    config.onFileWritten?.(eventPath, resolved)
    return c.json({
      ok: true,
      path: subPath,
      bytes: Buffer.byteLength(body.content, 'utf-8'),
      encoding: 'utf-8',
    })
  })

  app.delete('/agent/workspace/files/*', (c) => {
    const subPath = c.req.path.replace('/agent/workspace/files/', '')
    if (!subPath) return c.json({ error: 'Path required' }, 400)

    const resolved = resolveWithinRoot(requestRoot(c).root, subPath)
    if (!resolved) return c.json({ error: 'Path outside workspace' }, 400)
    if (!existsSync(resolved)) return c.json({ error: 'File not found' }, 404)
    if (isDirectoryPath(resolved)) {
      // Directories are only removed on explicit request — the Agent Files
      // panel relies on the plain DELETE refusing folders.
      if (c.req.query('recursive') !== 'true') {
        return c.json({ error: 'Path is a directory' }, 400)
      }
      // Never allow deleting the scope root itself.
      if (resolve(resolved) === resolve(requestRoot(c).root)) {
        return c.json({ error: 'Cannot delete the workspace root' }, 400)
      }
      rmSync(resolved, { recursive: true, force: true })
      config.onFileDeleted?.(workspaceRelativePath(workspaceDir, resolved))
      return c.json({ ok: true, deleted: subPath, recursive: true })
    }

    unlinkSync(resolved)
    config.onFileDeleted?.(workspaceRelativePath(workspaceDir, resolved))
    return c.json({ ok: true, deleted: subPath })
  })

  // Rename / move a file or directory. Uses the filesystem's native rename so
  // binary files, folders and large trees survive (the old client-side
  // read + write + delete lost data on case-insensitive filesystems when only
  // the case of a name changed).
  app.post('/agent/workspace/rename', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { from?: unknown; to?: unknown }
    if (typeof body.from !== 'string' || typeof body.to !== 'string' || !body.from || !body.to) {
      return c.json({ error: 'from and to are required' }, 400)
    }
    const { root } = requestRoot(c)
    const src = resolveWithinRoot(root, body.from)
    const dest = resolveWithinRoot(root, body.to)
    if (!src || !dest) return c.json({ error: 'Path outside workspace' }, 400)
    if (resolve(src) === resolve(root) || resolve(dest) === resolve(root)) {
      return c.json({ error: 'Cannot rename the workspace root' }, 400)
    }
    if (!existsSync(src)) return c.json({ error: 'Source not found' }, 404)
    if (src === dest) return c.json({ ok: true, from: body.from, to: body.to })
    if (isDirectoryPath(src) && isWithinRoot(src, dest)) {
      return c.json({ error: 'Cannot move a folder into itself' }, 400)
    }

    // A destination that "exists" only because the filesystem is
    // case-insensitive and it is the same entry as the source is a case-only
    // rename, which is allowed. Anything else is a real collision.
    const caseOnly = src.toLowerCase() === dest.toLowerCase()
    if (existsSync(dest) && !caseOnly) {
      return c.json({ error: 'Destination already exists' }, 409)
    }

    mkdirSync(dirname(dest), { recursive: true })
    if (caseOnly) {
      // Hop through a temp name so case-insensitive filesystems (macOS APFS,
      // Windows NTFS) actually change the stored case.
      const tmp = `${src}.shogo-rename-${process.pid}-${Date.now()}`
      renameSync(src, tmp)
      renameSync(tmp, dest)
    } else {
      renameSync(src, dest)
    }

    config.onFileDeleted?.(workspaceRelativePath(workspaceDir, src))
    if (!isDirectoryPath(dest)) {
      config.onFileWritten?.(workspaceRelativePath(workspaceDir, dest), dest)
    }
    return c.json({ ok: true, from: body.from, to: body.to })
  })

  // Flat list of every file path (⌘P index) — covers directories the lazy
  // tree hasn't loaded yet.
  //
  // `?stat=1` adds `entries: [{ path, size, mtimeMs }]` and raises the default
  // cap to the hard maximum: `shogo project push` diffs a local tree against
  // this list, and a silently truncated list would make real files look
  // deleted. The hidden/lazy dir sets below are what keeps `.git/`,
  // `node_modules/` and build output out of that diff entirely.
  app.get('/agent/workspace/file-list', async (c) => {
    const { root } = requestRoot(c)
    const stat = c.req.query('stat') === '1' || c.req.query('stat') === 'true'
    try {
      const limit = Number(c.req.query('limit'))
      return c.json(await listWorkspaceFiles(root, {
        ...(Number.isFinite(limit) && limit > 0 ? { limit } : {}),
        ...(stat ? { stat: true } : {}),
      }))
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : 'List failed' }, 500)
    }
  })

  // Full-text search (IDE Search view). Runs ripgrep when available, else a
  // bounded JS walker; honours .gitignore/.shogoignore and include/exclude globs.
  app.post('/agent/workspace/grep', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as Partial<GrepRequest>
    if (typeof body.query !== 'string') return c.json({ error: 'query is required' }, 400)
    const { root } = requestRoot(c)
    try {
      const res = await grepWorkspace(root, {
        query: body.query,
        regex: body.regex === true,
        caseSensitive: body.caseSensitive === true,
        include: typeof body.include === 'string' ? body.include : undefined,
        exclude: typeof body.exclude === 'string' ? body.exclude : undefined,
        limit: typeof body.limit === 'number' ? body.limit : undefined,
        maxPerFile: typeof body.maxPerFile === 'number' ? body.maxPerFile : undefined,
      })
      return c.json(res)
    } catch (err) {
      if (err instanceof GrepError) return c.json({ error: err.message }, 400)
      return c.json({ error: err instanceof Error ? err.message : 'Search failed' }, 500)
    }
  })

  // Copy a file or folder (Explorer Duplicate / Paste). `cpSync` is binary-safe
  // and recursive; an existing destination is a 409 so nothing is overwritten.
  app.post('/agent/workspace/copy', async (c) => {
    const body = (await c.req.json().catch(() => ({}))) as { from?: unknown; to?: unknown }
    if (typeof body.from !== 'string' || typeof body.to !== 'string' || !body.from || !body.to) {
      return c.json({ error: 'from and to are required' }, 400)
    }
    const { root } = requestRoot(c)
    const src = resolveWithinRoot(root, body.from)
    const dest = resolveWithinRoot(root, body.to)
    if (!src || !dest) return c.json({ error: 'Path outside workspace' }, 400)
    if (resolve(src) === resolve(root) || resolve(dest) === resolve(root)) {
      return c.json({ error: 'Cannot copy the workspace root' }, 400)
    }
    if (!existsSync(src)) return c.json({ error: 'Source not found' }, 404)
    if (existsSync(dest)) return c.json({ error: 'Destination already exists' }, 409)
    const srcIsDir = isDirectoryPath(src)
    if (srcIsDir && isWithinRoot(src, dest)) {
      return c.json({ error: 'Cannot copy a folder into itself' }, 400)
    }
    mkdirSync(dirname(dest), { recursive: true })
    cpSync(src, dest, { recursive: true, errorOnExist: true, force: false })
    if (!srcIsDir) config.onFileWritten?.(workspaceRelativePath(workspaceDir, dest), dest)
    return c.json({ ok: true, from: body.from, to: body.to })
  })

  // Create a directory. Unscoped, this is the agent-files panel's "New
  // Folder" and resolves under `files/`; with `?scope=project` (the IDE) it
  // resolves against the project root like every other scoped route.
  app.post('/agent/workspace/mkdir', async (c) => {
    const { path: dirPath } = await c.req.json() as { path: string }
    if (!dirPath) return c.json({ error: 'Path required' }, 400)

    const { root, scoped } = requestRoot(c)
    const resolved = scoped ? resolveWithinRoot(root, dirPath) : resolveWithinRoot(filesDir, dirPath)
    if (!resolved) return c.json({ error: scoped ? 'Path outside workspace' : 'Path outside files directory' }, 400)

    mkdirSync(resolved, { recursive: true })
    return c.json({ ok: true, path: dirPath })
  })

  app.get('/agent/workspace/download/*', async (c) => {
    const subPath = c.req.path.replace('/agent/workspace/download/', '')
    if (!subPath) return c.json({ error: 'Path required' }, 400)

    const { root, scoped } = requestRoot(c)
    let resolved = resolveWithinRoot(root, subPath)
    if (!resolved) return c.json({ error: 'Path outside workspace' }, 400)

    if (!existsSync(resolved)) {
      const fallback = scoped ? null : resolveWithinRoot(filesDir, subPath)
      if (fallback && existsSync(fallback)) {
        resolved = fallback
      } else {
        return c.json({ error: 'File not found' }, 404)
      }
    }
    if (isDirectoryPath(resolved)) return c.json({ error: 'Path is a directory' }, 400)

    const fileName = subPath.split('/').pop() || 'download'
    const ext = extname(fileName).toLowerCase()
    const contentType = DOWNLOAD_MIME_TYPES[ext] || 'application/octet-stream'
    const isInline = contentType.startsWith('image/') || contentType.startsWith('video/') || contentType === 'application/pdf'
    const stat = statSync(resolved)
    const headers: Record<string, string> = {
      'Content-Type': contentType,
      'Content-Disposition': `${isInline ? 'inline' : 'attachment'}; filename="${fileName}"`,
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges',
    }

    // `?w=<px>` asks for a small JPEG instead of the original — what a chat
    // thumbnail needs (SHO-620). Never an error: an unsupported type, a decode
    // we cannot do or a bad width all serve the original bytes, marked so the
    // client can tell.
    const previewWidth = clampPreviewWidth(c.req.query('w'))
    if (previewWidth !== null) {
      // A preview of a preview is pure waste: `.previews/` files are already
      // small (and uploads' own previews live there, SHO-407).
      const alreadyPreview = subPath.startsWith('.previews/') || subPath.includes('/.previews/')
      if (!alreadyPreview && canPreviewImage(ext)) {
        const preview = await buildWorkspacePreview({
          source: resolved,
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          width: previewWidth,
          cacheDir: join(workspaceDir, '.previews'),
        })
        if (preview) {
          return new Response(Bun.file(preview.path), {
            headers: {
              'Content-Type': 'image/jpeg',
              'Content-Length': String(preview.bytes),
              'Content-Disposition': `inline; filename="${fileName}"`,
              'X-Shogo-Preview': 'resized',
              // The name carries the source's mtime, but the URL does not, so
              // keep this short: an edited image must not stay stale for long.
              'Cache-Control': 'private, max-age=60',
              'Cross-Origin-Resource-Policy': 'cross-origin',
              'Access-Control-Allow-Origin': '*',
              'Access-Control-Expose-Headers': 'Content-Range, Content-Length, Accept-Ranges, X-Shogo-Preview',
            },
          })
        }
      }
      headers['X-Shogo-Preview'] = 'original'
      headers['Access-Control-Expose-Headers'] = 'Content-Range, Content-Length, Accept-Ranges, X-Shogo-Preview'
    }

    // Streamed, and ranged: a `<video>`/AVPlayer asks for `bytes=…` before it
    // will play, and seeking is a range request. Reading the whole file here
    // made every video download in full first.
    return fileRangeResponse({
      file: Bun.file(resolved),
      size: stat.size,
      rangeHeader: c.req.header('range'),
      headers,
    })
  })

  return app
}
