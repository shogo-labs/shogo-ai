// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Local-only read route for a file that is already on this machine's disk.
 *
 * On the desktop `share_file` hands out a `file://` URL, which a browser page
 * cannot fetch. The app's file viewer asks this route instead, by absolute
 * path, and serves the bytes from the same disk. It is mounted only by
 * `create-local-app.ts` — never in the cloud app — and it needs the desktop
 * session (unlike `/api/f/<token>`, where the token itself is the capability).
 *
 * Being the desktop, there is no folder allowlist: any absolute path that
 * exists is served (Russell, 2026-12-01). A relative path, or one written for
 * another OS, is `invalid_path` (400); a path that names nothing is
 * `file_not_found` (404).
 */

import { Hono } from 'hono'
import { stat } from 'fs/promises'
import { fileRangeResponse } from '@shogo/shared-runtime'
import { resolveLocalAbsoluteFileTarget } from '../lib/local-shared-file-target'
import { contentDispositionForFile, mimeTypeForFile } from '../lib/local-file-mime'
import { remoteAccessDisabledBody } from '../lib/remote-access'

function filenameFor(path: string): string {
  const filename = path.split(/[\\/]/).pop() || 'file'
  return filename.replace(/[\u0000-\u001f\u007f"\\]/g, '_').slice(0, 255) || 'file'
}

export function localFileReadRoutes(): Hono {
  const app = new Hono()

  app.get('/api/local-files', async (c: any) => {
    const auth = c.get('auth') as
      | { isAuthenticated?: boolean; tunnelAuthenticated?: boolean; via?: string }
      | undefined
    if (!auth?.isAuthenticated) {
      return c.json({ error: { code: 'unauthorized', message: 'Sign in to open local files' } }, 401)
    }
    // A read that arrived over the paired-device tunnel is never served: this
    // route takes an arbitrary absolute path, so it is local-window only
    // (SHO-755). A local session or local api-key read is unchanged.
    if (auth.tunnelAuthenticated || auth.via === 'tunnel') {
      return c.json(remoteAccessDisabledBody(), 403)
    }

    const path = c.req.query('path')
    if (!path) {
      return c.json({ error: { code: 'invalid_path', message: 'path is required' } }, 400)
    }

    let resolution
    try {
      resolution = await resolveLocalAbsoluteFileTarget({ path })
    } catch (error: any) {
      console.error('[LocalFileRead] Resolve failed:', error?.message || error)
      return c.json({ error: { code: 'read_failed', message: 'Could not read this file' } }, 500)
    }

    if (!resolution.ok) {
      if (resolution.reason === 'not_found') {
        return c.json({ error: { code: 'file_not_found', message: 'File not found' } }, 404)
      }
      return c.json(
        { error: { code: 'invalid_path', message: 'This is not a file path on this computer' } },
        400,
      )
    }

    try {
      const metadata = await stat(resolution.target)
      if (!metadata.isFile()) {
        return c.json({ error: { code: 'file_not_found', message: 'File not found' } }, 404)
      }
      const filename = filenameFor(path)
      const contentType = mimeTypeForFile(filename)
      const media = contentType.startsWith('video/') || contentType.startsWith('audio/')
      // Streamed from disk with `Range` support, so a video the viewer points
      // a `<video>` at starts and seeks without a full download (SHO-387).
      return fileRangeResponse({
        file: Bun.file(resolution.target),
        size: metadata.size,
        rangeHeader: c.req.header('range'),
        headers: {
          'Content-Type': contentType,
          'Content-Disposition': `${media ? 'inline' : contentDispositionForFile(filename)}; filename="${filename}"`,
          'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    } catch (error: any) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        return c.json({ error: { code: 'file_not_found', message: 'File not found' } }, 404)
      }
      console.error('[LocalFileRead] Read failed:', error?.message || error)
      return c.json({ error: { code: 'read_failed', message: 'Could not read this file' } }, 500)
    }
  })

  return app
}
