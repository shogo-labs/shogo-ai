// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `GET /agent/workspace/download/<path>?w=<px>` — a small JPEG for a chat
 * thumbnail instead of the original (SHO-620).
 *
 * A `generate_image` gallery is a handful of 2048 px PNGs; every chat thumbnail
 * downloaded the lot. The preview is built once, cached in `.previews/`, and
 * never turns a download into an error: an unsupported type, a decode we cannot
 * do or a bad width all serve the original bytes, marked `X-Shogo-Preview:
 * original`.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decode as decodeJpeg, encode as encodeJpeg } from 'jpeg-js'
import { encodePng, type RgbaImage } from '../native-release-assets'
import { workspaceFileRoutes, resolveWithinRoot } from '../workspace-file-routes'
import {
  buildWorkspacePreview,
  clampPreviewWidth,
  flattenOntoWhite,
  previewBuildStats,
  previewDimensions,
  previewFileName,
  resetPreviewBuildStats,
} from '../workspace-image-preview'

/** A solid-colour RGBA image with a transparent top-left quadrant. */
function fixtureRgba(width: number, height: number): RgbaImage {
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const i = (y * width + x) * 4
      const transparent = x < width / 2 && y < height / 2
      rgba[i] = 200
      rgba[i + 1] = 60
      rgba[i + 2] = 30
      rgba[i + 3] = transparent ? 0 : 255
    }
  }
  return { width, height, rgba }
}

/** `jpeg-js` wants `{ data, width, height }`, not the runtime's `rgba` field. */
function imageOf(image: RgbaImage): { data: Uint8Array; width: number; height: number } {
  return { data: image.rgba, width: image.width, height: image.height }
}

let workspace: string
let filesDir: string
let app: ReturnType<typeof workspaceFileRoutes>

beforeAll(() => {
  workspace = mkdtempSync(join(tmpdir(), 'shogo-image-preview-'))
  filesDir = join(workspace, 'files')
  mkdirSync(join(filesDir, 'gen'), { recursive: true })
  writeFileSync(join(filesDir, 'gen', 'wide.png'), encodePng(fixtureRgba(200, 100)))
  writeFileSync(join(filesDir, 'gen', 'photo.jpg'), encodeJpeg(imageOf(fixtureRgba(320, 240)), 90).data)
  writeFileSync(join(filesDir, 'gen', 'alpha.png'), encodePng(fixtureRgba(64, 64)))
  writeFileSync(join(filesDir, 'gen', 'corrupt.png'), Buffer.from('definitely not a png'))
  writeFileSync(join(filesDir, 'gen', 'anim.gif'), Buffer.from('GIF89a-not-really'))
  writeFileSync(join(filesDir, 'gen', 'vector.svg'), Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'))
  writeFileSync(join(filesDir, 'gen', 'range.bin'), '0123456789')
  writeFileSync(join(tmpdir(), 'shogo-image-preview-outside.png'), encodePng(fixtureRgba(8, 8)))
})

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true })
  rmSync(join(tmpdir(), 'shogo-image-preview-outside.png'), { force: true })
})

beforeEach(() => {
  resetPreviewBuildStats()
  rmSync(previewDir(), { recursive: true, force: true })
  app = workspaceFileRoutes({
    workspaceDir: workspace,
    filesDir,
    getProjectRoot: () => workspace,
  })
})

const download = (path: string, init?: RequestInit) =>
  app.fetch(new Request(`http://runtime/agent/workspace/download/${path}`, init))

const previewDir = () => join(workspace, '.previews')

describe('clampPreviewWidth', () => {
  test('no width means no preview', () => {
    expect(clampPreviewWidth(undefined)).toBeNull()
    expect(clampPreviewWidth('')).toBeNull()
    expect(clampPreviewWidth('wide')).toBeNull()
    expect(clampPreviewWidth('0')).toBeNull()
    expect(clampPreviewWidth('-200')).toBeNull()
  })

  test('clamps to 64–1024', () => {
    expect(clampPreviewWidth('640')).toBe(640)
    expect(clampPreviewWidth('1')).toBe(64)
    expect(clampPreviewWidth('5000')).toBe(1024)
  })
})

describe('preview sizing', () => {
  test('the long side becomes the requested width', () => {
    expect(previewDimensions(2048, 1024, 640)).toEqual({ width: 640, height: 320 })
    expect(previewDimensions(1024, 2048, 640)).toEqual({ width: 320, height: 640 })
  })

  test('a small image is never upscaled', () => {
    expect(previewDimensions(120, 80, 640)).toEqual({ width: 120, height: 80 })
  })

  test('alpha is flattened onto white', () => {
    const flat = flattenOntoWhite(fixtureRgba(8, 8))
    expect([flat.rgba[0], flat.rgba[1], flat.rgba[2], flat.rgba[3]]).toEqual([255, 255, 255, 255])
    const opaque = 7 * 4
    expect([flat.rgba[opaque], flat.rgba[opaque + 1], flat.rgba[opaque + 2]]).toEqual([200, 60, 30])
  })

  test('the cache name carries the source version and width', () => {
    const one = previewFileName('/w/files/a.png', 1000, 20, 640)
    expect(one).toBe(previewFileName('/w/files/a.png', 1000, 20, 640))
    expect(one).not.toBe(previewFileName('/w/files/a.png', 1001, 20, 640))
    expect(one).not.toBe(previewFileName('/w/files/a.png', 1000, 20, 320))
    expect(one.endsWith('-w640-a.png.jpg')).toBe(true)
  })
})

describe('download ?w= (the route)', () => {
  test('serves a JPEG whose long side is the requested width', async () => {
    const original = statSync(join(filesDir, 'gen', 'wide.png')).size
    const res = await download('files/gen/wide.png?w=64')

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    expect(res.headers.get('x-shogo-preview')).toBe('resized')

    const body = Buffer.from(await res.arrayBuffer())
    const decoded = decodeJpeg(body, { useTArray: true, formatAsRGBA: true })
    expect(decoded.width).toBe(64)
    expect(decoded.height).toBe(32)
    expect(body.length).toBeLessThan(original)
    expect(existsSync(previewDir())).toBe(true)
  })

  test('a JPEG source previews too', async () => {
    const res = await download('files/gen/photo.jpg?w=160')
    expect(res.headers.get('content-type')).toBe('image/jpeg')
    const decoded = decodeJpeg(Buffer.from(await res.arrayBuffer()), { useTArray: true })
    expect(Math.max(decoded.width, decoded.height)).toBe(160)
  })

  test('clamps a huge width instead of decoding into a wall', async () => {
    const res = await download('files/gen/wide.png?w=5000')
    const decoded = decodeJpeg(Buffer.from(await res.arrayBuffer()), { useTArray: true })
    expect(Math.max(decoded.width, decoded.height)).toBeLessThanOrEqual(1024)
  })

  test('alpha is flattened onto white, not black', async () => {
    const res = await download('files/gen/alpha.png?w=64')
    const decoded = decodeJpeg(Buffer.from(await res.arrayBuffer()), { useTArray: true, formatAsRGBA: true })
    // Top-left quadrant was fully transparent: it must be white, not black.
    const [r, g, b] = [decoded.data[0]!, decoded.data[1]!, decoded.data[2]!]
    expect(r).toBeGreaterThan(230)
    expect(g).toBeGreaterThan(230)
    expect(b).toBeGreaterThan(230)
  })

  test('a second request is served from the cache and does not decode again', async () => {
    const source = join(filesDir, 'gen', 'wide.png')
    const stat = statSync(source)
    const target = join(previewDir(), previewFileName(source, stat.mtimeMs, stat.size, 96))

    await download('files/gen/wide.png?w=96')
    expect(previewBuildStats().builds).toBe(1)
    const cached = readFileSync(target)
    const cachedMtime = statSync(target).mtimeMs

    const res = await download('files/gen/wide.png?w=96')
    expect(res.status).toBe(200)
    expect(res.headers.get('x-shogo-preview')).toBe('resized')
    expect(previewBuildStats()).toEqual({ builds: 1, cacheHits: 1 })
    // Not rewritten: same bytes, same mtime.
    expect(statSync(target).mtimeMs).toBe(cachedMtime)
    expect(readFileSync(target).equals(cached)).toBe(true)
  })

  test('concurrent requests for the same preview share one build', async () => {
    const responses = await Promise.all([
      download('files/gen/photo.jpg?w=80'),
      download('files/gen/photo.jpg?w=80'),
      download('files/gen/photo.jpg?w=80'),
      download('files/gen/photo.jpg?w=80'),
    ])
    expect(responses.map((res) => res.status)).toEqual([200, 200, 200, 200])
    expect(previewBuildStats().builds).toBe(1)
  })

  test('an unsupported type is served as the original bytes', async () => {
    const original = readFileSync(join(filesDir, 'gen', 'anim.gif'))
    const res = await download('files/gen/anim.gif?w=64')
    expect(res.status).toBe(200)
    expect(res.headers.get('x-shogo-preview')).toBe('original')
    expect(Buffer.from(await res.arrayBuffer()).equals(original)).toBe(true)

    const svg = await download('files/gen/vector.svg?w=64')
    expect(svg.headers.get('content-type')).toBe('image/svg+xml')
    expect(svg.headers.get('x-shogo-preview')).toBe('original')
  })

  test('a corrupt PNG is served as the original bytes, never a 500', async () => {
    const original = readFileSync(join(filesDir, 'gen', 'corrupt.png'))
    const res = await download('files/gen/corrupt.png?w=64')
    expect(res.status).toBe(200)
    expect(res.headers.get('x-shogo-preview')).toBe('original')
    expect(Buffer.from(await res.arrayBuffer()).equals(original)).toBe(true)
  })

  test('a path that tries to escape the workspace never serves an outside file', async () => {
    // `c.req.path` keeps percent-encoding, so an encoded traversal is a literal
    // (missing) name; a real one is refused by the boundary check. Either way:
    // never a file from outside, never a 500.
    for (const attempt of [
      'files/..%2f..%2f..%2fshogo-image-preview-outside.png',
      '%2fetc%2fpasswd.png',
    ]) {
      const res = await download(`${attempt}?w=64`)
      expect([400, 404]).toContain(res.status)
    }
    expect(resolveWithinRoot(workspace, '../../shogo-image-preview-outside.png')).toBeNull()
  })

  test('without w the bytes and the range behaviour are unchanged', async () => {
    const plain = await download('files/gen/range.bin')
    expect(plain.status).toBe(200)
    expect(plain.headers.get('x-shogo-preview')).toBeNull()
    expect(await plain.text()).toBe('0123456789')

    const ranged = await download('files/gen/range.bin', { headers: { range: 'bytes=2-5' } })
    expect(ranged.status).toBe(206)
    expect(await ranged.text()).toBe('2345')

    const image = await download('files/gen/wide.png', { headers: { range: 'bytes=0-7' } })
    expect(image.status).toBe(206)
    expect(image.headers.get('content-type')).toBe('image/png')
  })

  test('a workspace preview of an already-small preview is not rebuilt', async () => {
    const first = await download('files/gen/wide.png?w=64')
    const previewName = previewFileName(
      join(filesDir, 'gen', 'wide.png'),
      statSync(join(filesDir, 'gen', 'wide.png')).mtimeMs,
      statSync(join(filesDir, 'gen', 'wide.png')).size,
      64,
    )
    expect(first.status).toBe(200)
    const builds = previewBuildStats().builds
    const res = await download(`.previews/${previewName}?w=32`)
    expect(res.status).toBe(200)
    expect(res.headers.get('x-shogo-preview')).toBe('original')
    expect(previewBuildStats().builds).toBe(builds)
  })

  test('no preview is built for an image that does not exist', async () => {
    const res = await download('files/gen/missing.png?w=64')
    expect(res.status).toBe(404)
  })
})

describe('buildWorkspacePreview', () => {
  test('returns null for a file it cannot decode', async () => {
    const result = await buildWorkspacePreview({
      source: join(filesDir, 'gen', 'corrupt.png'),
      mtimeMs: statSync(join(filesDir, 'gen', 'corrupt.png')).mtimeMs,
      size: statSync(join(filesDir, 'gen', 'corrupt.png')).size,
      width: 64,
      cacheDir: previewDir(),
    })
    expect(result).toBeNull()
  })
})
