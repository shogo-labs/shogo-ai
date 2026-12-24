// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { inflateSync } from 'node:zlib'
import { BUDDY_ANIMS, BUDDY_PRESET_IDS } from '@shogo/shared-app/buddy-assets'

const ROOT = join(import.meta.dir, '../../assets/buddy')
const MAP_FILE = join(import.meta.dir, '../buddy-assets.ts')
/**
 * The set must stay comfortably inside the app download. The main buddy is exported at 1080 px
 * (SHO-646; ~11 MB) because the app and shogo.ai show it large, so it has its own allowance; the
 * other presets are exported at 512 px.
 */
const MAIN_PRESET = 'classic'
const MAIN_BUDGET_BYTES = 14 * 1024 * 1024
/**
 * Per-preset allowance, multiplied by the number of presets, so the ceiling follows the size of
 * the set: the 512 px export averages ~5.7 MB a preset, and adding one must not need this edited.
 */
const PRESET_BUDGET_BYTES = 6 * 1024 * 1024
const BUDGET_BYTES = PRESET_BUDGET_BYTES * (BUDDY_PRESET_IDS.length - 1)
/**
 * Smallest edge each file may have. shogo.ai draws the other presets on a 150 px stage and the
 * avatars as 48 px chips; an iPhone renders those at 3x (450 px / 144 px), so the old 256 px
 * loops and 128 px avatars were stretched and looked pixelated in Safari.
 */
const MIN_EDGE = { main: 1080, preset: 512, avatar: 256 }
/**
 * How far the transparent rim may sit above the body beside it, in luminance (median over every
 * partly transparent pixel). The keyer keys off a light studio backdrop, so backdrop left in the
 * rim — or in the pocket between the legs — shows up as a white outline on every dark page.
 * Same measurement as `scripts/buddy-assets/check_edges.py`; before SHO-642 the set measured
 * +12…+45, and the shipped set measures at most −1.7.
 */
const HALO_TOLERANCE = 6

function size(file: string): number {
  return statSync(file).size
}

type Pixels = { width: number; height: number; data: Uint8Array }

/** Canvas size from the WebP header, so animated loops (which Bun.Image cannot decode) are checked too. */
function webpSize(file: string): { width: number; height: number } {
  const b = readFileSync(file)
  if (b.toString('ascii', 0, 4) !== 'RIFF' || b.toString('ascii', 8, 12) !== 'WEBP') throw new Error(`${file} is not a WebP`)
  const chunk = b.toString('ascii', 12, 16)
  if (chunk === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) }
  if (chunk === 'VP8L') {
    const bits = b.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  if (chunk === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
  throw new Error(`${file}: unknown WebP chunk ${chunk}`)
}

/** Bun.Image can only decode still WebPs, so the still/avatar stand in for the animated loops. */
async function webpPixels(file: string): Promise<Pixels> {
  const BunImage = (globalThis as unknown as { Bun?: { Image?: new (bytes: Uint8Array) => { png: () => { bytes: () => Promise<Uint8Array> } } } })
    .Bun?.Image
  if (!BunImage) throw new Error('the halo guard needs Bun.Image (Bun >= 1.4)')
  return pngPixels(await new BunImage(readFileSync(file)).png().bytes())
}

/** Minimal PNG reader: Bun.Image hands back 8-bit RGBA, which is all this guard needs. */
function pngPixels(png: Uint8Array): Pixels {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  const idat: Uint8Array[] = []
  let width = 0
  let height = 0
  for (let p = 8; p < png.length; ) {
    const length = view.getUint32(p)
    const type = String.fromCharCode(...png.subarray(p + 4, p + 8))
    if (type === 'IHDR') {
      width = view.getUint32(p + 8)
      height = view.getUint32(p + 12)
      // depth 8, colour type 6 (RGBA), no interlace
      if (png[p + 16] !== 8 || png[p + 17] !== 6 || png[p + 20] !== 0) throw new Error(`unsupported PNG ${width}x${height}`)
    } else if (type === 'IDAT') idat.push(png.subarray(p + 8, p + 8 + length))
    else if (type === 'IEND') break
    p += 12 + length
  }
  const raw = new Uint8Array(inflateSync(Buffer.concat(idat)))
  const stride = width * 4
  const data = new Uint8Array(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1))
    const row = data.subarray(y * stride, (y + 1) * stride)
    const prev = y > 0 ? data.subarray((y - 1) * stride, y * stride) : undefined
    for (let x = 0; x < stride; x++) {
      const left = x >= 4 ? row[x - 4] : 0
      const up = prev ? prev[x] : 0
      const upLeft = prev && x >= 4 ? prev[x - 4] : 0
      const estimate =
        filter === 1 ? left
        : filter === 2 ? up
        : filter === 3 ? (left + up) >> 1
        : filter === 4
          ? (() => {
              const p = left + up - upLeft
              const [pa, pb, pc] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)]
              return pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft
            })()
          : 0
      row[x] = (line[x] + estimate) & 0xff
    }
  }
  return { width, height, data }
}

/** Median luminance gap between the transparent rim and the opaque body nearest to it. */
function edgeExcess({ width, height, data }: Pixels): number {
  const count = width * height
  const luminance = new Float64Array(count)
  const alpha = new Uint8Array(count)
  const nearest = new Float64Array(count)
  const seen = new Uint8Array(count)
  const queue: number[] = []
  for (let i = 0; i < count; i++) {
    luminance[i] = 0.2126 * data[i * 4] + 0.7152 * data[i * 4 + 1] + 0.0722 * data[i * 4 + 2]
    alpha[i] = data[i * 4 + 3]
    if (alpha[i] === 255) {
      nearest[i] = luminance[i]
      seen[i] = 1
      queue.push(i)
    }
  }
  // Grow the body's colour outwards so every semi-transparent pixel can be compared with the
  // body pixel beside it — a global body average is skewed by dark glasses, hats and tails.
  for (let head = 0; head < queue.length; head++) {
    const i = queue[head]
    const x = i % width
    const y = (i - x) / width
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx
        const ny = y + dy
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue
        const j = ny * width + nx
        if (seen[j]) continue
        seen[j] = 1
        nearest[j] = nearest[i]
        queue.push(j)
      }
    }
  }
  const deltas: number[] = []
  for (let i = 0; i < count; i++) {
    if (alpha[i] > 0 && alpha[i] < 255 && seen[i]) deltas.push(luminance[i] - nearest[i])
  }
  if (deltas.length === 0) return 0
  deltas.sort((a, b) => a - b)
  return deltas[deltas.length >> 1]
}

describe('buddy assets', () => {
  test('every preset ships every loop, plus a still and an avatar', () => {
    for (const preset of BUDDY_PRESET_IDS) {
      for (const anim of BUDDY_ANIMS) {
        const file = join(ROOT, preset, `${anim}.webp`)
        expect(size(file)).toBeGreaterThan(0)
      }
      expect(size(join(ROOT, preset, 'still.webp'))).toBeGreaterThan(0)
      expect(size(join(ROOT, preset, 'avatar.webp'))).toBeGreaterThan(0)
    }
  })

  test('has no stray files', () => {
    const expected = new Set(['still.webp', 'avatar.webp', ...BUDDY_ANIMS.map((anim) => `${anim}.webp`)])
    for (const preset of BUDDY_PRESET_IDS) {
      for (const file of readdirSync(join(ROOT, preset))) expect(expected.has(file)).toBe(true)
    }
    expect(readdirSync(ROOT).sort()).toEqual([...BUDDY_PRESET_IDS].sort())
  })

  test('every loop, still and avatar is big enough to stay sharp on a 3x screen', () => {
    const small: string[] = []
    for (const preset of BUDDY_PRESET_IDS) {
      const edge = preset === MAIN_PRESET ? MIN_EDGE.main : MIN_EDGE.preset
      for (const name of [...BUDDY_ANIMS, 'still']) {
        const { width, height } = webpSize(join(ROOT, preset, `${name}.webp`))
        if (Math.min(width, height) < edge) small.push(`${preset}/${name}.webp ${width}x${height} < ${edge}`)
      }
      const avatar = webpSize(join(ROOT, preset, 'avatar.webp'))
      if (Math.min(avatar.width, avatar.height) < MIN_EDGE.avatar) {
        small.push(`${preset}/avatar.webp ${avatar.width}x${avatar.height} < ${MIN_EDGE.avatar}`)
      }
    }
    expect(small).toEqual([])
  })

  test('the main buddy stays under its 14 MB budget', () => {
    let total = 0
    for (const file of readdirSync(join(ROOT, MAIN_PRESET))) total += size(join(ROOT, MAIN_PRESET, file))
    expect(total).toBeLessThan(MAIN_BUDGET_BYTES)
  })

  test('the other presets stay under their per-preset budget', () => {
    let total = 0
    for (const preset of BUDDY_PRESET_IDS) {
      if (preset === MAIN_PRESET) continue
      for (const file of readdirSync(join(ROOT, preset))) total += size(join(ROOT, preset, file))
    }
    expect(total).toBeLessThan(BUDGET_BYTES)
  })

  /**
   * The buddy is drawn on transparent backgrounds, so any backdrop left in the semi-transparent
   * rim reads as a white halo on every dark page (SHO-642). The still and the avatar are keyed
   * from the same idle frame as the loops, so they catch a keyer regression on their own.
   */
  test('no preset ships a light halo around the character', async () => {
    const halos: string[] = []
    for (const preset of BUDDY_PRESET_IDS) {
      for (const file of ['still.webp', 'avatar.webp']) {
        const excess = edgeExcess(await webpPixels(join(ROOT, preset, file)))
        if (excess > HALO_TOLERANCE) halos.push(`${preset}/${file}: edge +${excess.toFixed(1)} over the body`)
      }
    }
    expect(halos).toEqual([])
  })

  /**
   * The map is the only thing standing between the app and a broken bundle:
   * Bun and `tsc` both accept a `require()` path that does not exist, and the
   * test-suite mock hides it, so a path off by one directory (the map once
   * pointed at `apps/assets/buddy/…`, which Metro cannot resolve) only shows up
   * as a red screen in the app. Resolve every path the way Metro will.
   */
  test('every require in the map points at a file that exists', () => {
    const paths = [...readFileSync(MAP_FILE, 'utf8').matchAll(/require\("([^"]+\.webp)"\)/g)].map((match) => match[1])
    const expected = BUDDY_PRESET_IDS.flatMap((preset) => [
      ...BUDDY_ANIMS.map((anim) => `../assets/buddy/${preset}/${anim}.webp`),
      `../assets/buddy/${preset}/still.webp`,
      `../assets/buddy/${preset}/avatar.webp`,
    ])
    // Both directions: a missing require leaves a preset short, a stray one is dead weight.
    expect(new Set(paths)).toEqual(new Set(expected))
    for (const path of paths) {
      expect(existsSync(resolve(import.meta.dir, '..', path)), `${path} does not exist`).toBe(true)
    }
  })
})
