// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The server half of SHO-626: what the chat viewer is promised when it opens a
 * file it cannot preview.
 *
 * `ShareFileView` no longer reads the body of a zip — it sends one
 * `Range: bytes=0-0` probe and takes the size from `Content-Range`, and its
 * Download hands the same link to the platform's downloader. Both of those
 * only work if the download route really answers a byte range and really
 * labels the file an attachment; the component test mocks `fetch`, so it would
 * stay green against a route that ignored `Range` and streamed 50 MB.
 *
 * Drives the real route over a real (sparse) 50 MB zip on disk.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { closeSync, mkdirSync, mkdtempSync, openSync, ftruncateSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const projects: Record<string, { workspaceId: string }> = {}
mock.module('../../lib/prisma', () => ({
  prisma: {
    project: {
      findUnique: async ({ where }: { where: { id: string } }) => {
        const project = projects[where.id]
        return project ? { workspaceId: project.workspaceId, workingMode: 'managed', projectFolders: [] } : null
      },
    },
  },
}))

const { signSharedFileToken } = await import('../../lib/shared-file-token')
const { localSharedFileRoutes } = await import('../local-shared-files')

/** 50 MB, sparse: the size the card reports without the test paying for it. */
const ZIP_SIZE = 50 * 1024 * 1024
const originalSecret = process.env.BETTER_AUTH_SECRET
let workspacesDir = ''
let app: ReturnType<typeof localSharedFileRoutes>

function link(path: string, exp = Math.floor(Date.now() / 1000) + 3600) {
  return signSharedFileToken({ workspaceId: 'ws-1', path, exp })
}

beforeAll(() => {
  workspacesDir = mkdtempSync(join(tmpdir(), 'qa-sho626-'))
  const mergedRoot = join(workspacesDir, '.workspace-roots', 'ws-1')
  mkdirSync(join(mergedRoot, 'exports'), { recursive: true })

  const zip = join(mergedRoot, 'exports', 'renders.zip')
  const fd = openSync(zip, 'w')
  ftruncateSync(fd, ZIP_SIZE)
  closeSync(fd)
  writeFileSync(zip, 'PK\u0003\u0004', { flag: 'r+' })

  app = localSharedFileRoutes({ workspacesDir })
})

afterAll(() => {
  rmSync(workspacesDir, { recursive: true, force: true })
  if (originalSecret === undefined) delete process.env.BETTER_AUTH_SECRET
  else process.env.BETTER_AUTH_SECRET = originalSecret
})

beforeEach(() => {
  process.env.BETTER_AUTH_SECRET = 'qa-sho626-probe-secret'
  for (const key of Object.keys(projects)) delete projects[key]
  projects['proj-a'] = { workspaceId: 'ws-1' }
})

function probe(path = 'exports/renders.zip', token = link(path)) {
  return app.fetch(
    new Request(`http://localhost/api/f/${token}`, { headers: { range: 'bytes=0-0' } }),
  )
}

describe('a zip the viewer cannot preview', () => {
  it('is described by one one-byte probe: size in Content-Range, no body', async () => {
    const response = await probe()

    expect(response.status).toBe(206)
    expect(response.headers.get('content-range')).toBe(`bytes 0-0/${ZIP_SIZE}`)
    expect(response.headers.get('accept-ranges')).toBe('bytes')
    // One byte on the wire, not fifty megabytes: this is what the pane reads.
    expect(response.headers.get('content-length')).toBe('1')
    expect((await response.arrayBuffer()).byteLength).toBe(1)
  })

  it('is an attachment with its own file name, so the download saves a zip', async () => {
    const response = await probe()

    expect(response.headers.get('content-type')).toBe('application/zip')
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="renders.zip"')
  })

  it('streams the whole file when the download is actually asked for', async () => {
    const response = await app.fetch(new Request(`http://localhost/api/f/${link('exports/renders.zip')}`))

    expect(response.status).toBe(200)
    expect(response.headers.get('content-length')).toBe(String(ZIP_SIZE))
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="renders.zip"')
    // Read the first chunk only: the point is that the body is a stream the
    // desktop download manager can write to disk, not a buffered payload.
    const reader = response.body!.getReader()
    const first = await reader.read()
    expect(first.value!.byteLength).toBeGreaterThan(0)
    expect(first.value!.subarray(0, 4)).toEqual(new Uint8Array([0x50, 0x4b, 0x03, 0x04]))
    await reader.cancel()
  })

  it('answers the download flag with the same saved file', async () => {
    // The viewer always appends `?dl=1`; for a zip the disposition already
    // says attachment, and it must stay that way.
    const response = await app.fetch(
      new Request(`http://localhost/api/f/${link('exports/renders.zip')}?dl=1`, {
        headers: { range: 'bytes=0-0' },
      }),
    )

    expect(response.status).toBe(206)
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="renders.zip"')
  })

  it('answers an expired probe with the code the pane turns into words', async () => {
    const response = await probe('exports/renders.zip', link('exports/renders.zip', 1))

    expect(response.status).toBe(404)
    expect(await response.json()).toEqual({
      error: { code: 'expired', message: 'This download link has expired' },
    })
  })
})
