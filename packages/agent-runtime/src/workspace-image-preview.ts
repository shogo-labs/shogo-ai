// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A small JPEG for a workspace image, built once and cached on disk.
 *
 * A chat with agent images used to download every original — a `generate_image`
 * gallery is a handful of 2048 px PNGs, several MB each, and on a
 * desktop-hosted workspace those come through the tunnel in 4 MiB chunks. A
 * thumbnail paints a few hundred CSS pixels; handing it the original is the
 * difference between a chat that opens and one that crawls (SHO-620).
 *
 * The route is `GET /agent/workspace/download/<path>?w=<px>`; see
 * `workspace-file-routes.ts`. Previews live in `.previews/` next to the uploads'
 * own previews (SHO-407), keyed by source path + mtime + size + width, so a
 * rewritten image is a new file and an unchanged one is a hit.
 *
 * **Why `jpeg-js`.** It is pure JS with no native build, so the same code runs in
 * a desktop pod and a cloud runtime; a native codec would be a per-platform
 * binary in the release matrix. PNG decoding reuses `decodePng` from
 * `native-release-assets.ts`, the codec the store-asset generator already ships.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, extname, join } from 'node:path'
import { decode as decodeJpeg, encode as encodeJpeg } from 'jpeg-js'
import { decodePng, resizeRgba, type RgbaImage } from './native-release-assets'

/** Narrowest preview we build; below this it is not worth the decode. */
export const MIN_PREVIEW_WIDTH = 64
/** Widest preview we build, whatever the request asks for. */
export const MAX_PREVIEW_WIDTH = 1024
/** What a chat thumbnail asks for — the widest a chat image ever paints. */
export const DEFAULT_PREVIEW_WIDTH = 640
/** JPEG quality: a 640 px photo lands around 60–120 KB at this setting. */
const JPEG_QUALITY = 78
/** How many previews may be decoded at once per runtime. */
export const MAX_CONCURRENT_PREVIEW_BUILDS = 2

const PREVIEW_TYPES = new Set(['.png', '.jpg', '.jpeg'])

/**
 * The width a request asked for, clamped, or null when it did not ask for a
 * preview (an absent, empty or non-numeric `w`).
 *
 * Null means "serve the original exactly as before" — a bad `w` must never turn
 * a download into an error.
 */
export function clampPreviewWidth(raw: string | undefined | null): number | null {
  if (raw === undefined || raw === null) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.min(MAX_PREVIEW_WIDTH, Math.max(MIN_PREVIEW_WIDTH, Math.round(value)))
}

/** A file type we can decode and re-encode. Anything else is served as-is. */
export function canPreviewImage(ext: string): boolean {
  return PREVIEW_TYPES.has(ext.toLowerCase())
}

const EXT_TO_FORMAT = new Map([
  ['.png', 'png'],
  ['.jpg', 'jpeg'],
  ['.jpeg', 'jpeg'],
])

/** A preview's page size: the long side becomes `maxSide`, never upscaled. */
export function previewDimensions(
  width: number,
  height: number,
  maxSide: number,
): { width: number; height: number } {
  const longest = Math.max(width, height)
  if (!width || !height || longest <= maxSide) return { width, height }
  const scale = maxSide / longest
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  }
}

/**
 * Composite onto white. A generated PNG often has transparent corners; JPEG has
 * no alpha, and a bare RGB write would turn those pixels black.
 */
export function flattenOntoWhite(image: RgbaImage): RgbaImage {
  const { rgba } = image
  let opaque = true
  for (let index = 3; index < rgba.length; index += 4) {
    if (rgba[index] !== 255) {
      opaque = false
      break
    }
  }
  if (opaque) return image

  const out = new Uint8Array(rgba.length)
  for (let index = 0; index < rgba.length; index += 4) {
    const alpha = rgba[index + 3]! / 255
    out[index] = Math.round(rgba[index]! * alpha + 255 * (1 - alpha))
    out[index + 1] = Math.round(rgba[index + 1]! * alpha + 255 * (1 - alpha))
    out[index + 2] = Math.round(rgba[index + 2]! * alpha + 255 * (1 - alpha))
    out[index + 3] = 255
  }
  return { width: image.width, height: image.height, rgba: out }
}

function decodeImage(bytes: Buffer, ext: string): RgbaImage | null {
  const format = EXT_TO_FORMAT.get(ext.toLowerCase())
  try {
    if (format === 'png') return decodePng(bytes)
    if (format === 'jpeg') {
      const decoded = decodeJpeg(bytes, { useTArray: true, formatAsRGBA: true })
      return { width: decoded.width, height: decoded.height, rgba: decoded.data }
    }
  } catch {
    // A palette, 16-bit or interlaced PNG, an animated GIF renamed `.jpg`, a
    // corrupt file: not previewable. The caller serves the original bytes.
  }
  return null
}

/** Stable name for a preview: the source, its version, and the width asked for. */
export function previewFileName(
  source: string,
  mtimeMs: number,
  size: number,
  width: number,
): string {
  const key = `${source}|${Math.round(mtimeMs)}|${size}|${width}`
  let hash = 0x811c9dc5
  for (let index = 0; index < key.length; index += 1) {
    hash ^= key.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  const tail = (source.split(/[\\/]/).pop() || 'image').replace(/[^a-zA-Z0-9._-]/g, '_').slice(-40)
  return `thumb-${hash.toString(16)}-w${width}-${tail}.jpg`
}

export interface WorkspacePreview {
  /** Absolute path of the cached JPEG. */
  path: string
  bytes: number
  /** True when an earlier build produced this file and nothing was decoded. */
  servedFromCache: boolean
}

export interface WorkspacePreviewOptions {
  /** Absolute path of the original. */
  source: string
  mtimeMs: number
  size: number
  /** Long side of the preview, already clamped by the caller. */
  width: number
  /** Absolute `.previews/` directory the JPEG lands in. */
  cacheDir: string
}

/** Test seam: how many previews were actually decoded and encoded. */
let buildCount = 0
let cacheHitCount = 0

export function previewBuildStats(): { builds: number; cacheHits: number } {
  return { builds: buildCount, cacheHits: cacheHitCount }
}

export function resetPreviewBuildStats(): void {
  buildCount = 0
  cacheHitCount = 0
}

const inFlightBuilds = new Map<string, Promise<WorkspacePreview | null>>()
let activeBuilds = 0
const buildWaiters: Array<() => void> = []

async function acquireBuildSlot(): Promise<void> {
  if (activeBuilds < MAX_CONCURRENT_PREVIEW_BUILDS) {
    activeBuilds += 1
    return
  }
  await new Promise<void>((resolve) => {
    buildWaiters.push(() => {
      activeBuilds += 1
      resolve()
    })
  })
}

function releaseBuildSlot(): void {
  activeBuilds = Math.max(0, activeBuilds - 1)
  buildWaiters.shift()?.()
}

function describeCachedFile(target: string): WorkspacePreview | null {
  if (!existsSync(target)) return null
  try {
    return { path: target, bytes: statSync(target).size, servedFromCache: true }
  } catch {
    return null
  }
}

function writePreview(
  options: WorkspacePreviewOptions,
  target: string,
): WorkspacePreview | null {
  const ext = extname(options.source)
  const decoded = decodeImage(readFileSync(options.source), ext)
  if (!decoded) return null

  const flattened = flattenOntoWhite(decoded)
  const size = previewDimensions(flattened.width, flattened.height, options.width)
  const resized =
    size.width === flattened.width && size.height === flattened.height
      ? flattened
      : resizeRgba(flattened, size.width, size.height)

  const encoded = encodeJpeg(
    { data: resized.rgba, width: resized.width, height: resized.height },
    JPEG_QUALITY,
  )
  const buffer = encoded.data

  buildCount += 1
  mkdirSync(dirname(target), { recursive: true })
  // Written beside the target and renamed, so a concurrent reader never sees a
  // half-written JPEG.
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(temp, buffer)
  renameSync(temp, target)
  return { path: target, bytes: buffer.length, servedFromCache: false }
}

/**
 * The preview for `options.source` at `options.width`, building it if this is
 * the first request. Resolves null when the image cannot be previewed, so the
 * caller can fall back to the original bytes.
 *
 * Concurrent requests for the same file share one build, and at most
 * `MAX_CONCURRENT_PREVIEW_BUILDS` files are decoded at a time.
 */
export async function buildWorkspacePreview(
  options: WorkspacePreviewOptions,
): Promise<WorkspacePreview | null> {
  const target = join(
    options.cacheDir,
    previewFileName(options.source, options.mtimeMs, options.size, options.width),
  )

  const cached = describeCachedFile(target)
  if (cached) {
    cacheHitCount += 1
    return cached
  }

  const running = inFlightBuilds.get(target)
  if (running) {
    const result = await running
    return result ? { ...result, servedFromCache: true } : null
  }

  const job = (async (): Promise<WorkspacePreview | null> => {
    await acquireBuildSlot()
    try {
      // Another runtime process (or this one, before the map was set) may have
      // written it while we waited for a slot.
      const again = describeCachedFile(target)
      if (again) return again
      return writePreview(options, target)
    } catch {
      return null
    } finally {
      releaseBuildSlot()
      inFlightBuilds.delete(target)
    }
  })()

  inFlightBuilds.set(target, job)
  return job
}
