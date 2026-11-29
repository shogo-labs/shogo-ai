// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, test } from 'bun:test'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { BUDDY_ANIMS, BUDDY_PRESET_IDS } from '@shogo/shared-app/buddy-assets'

const ROOT = join(import.meta.dir, '../../assets/buddy')
const MAP_FILE = join(import.meta.dir, '../buddy-assets.ts')
/** The set must stay comfortably inside the app download. */
const BUDGET_BYTES = 30 * 1024 * 1024

function size(file: string): number {
  return statSync(file).size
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

  test('stays under the 30 MB budget', () => {
    let total = 0
    for (const preset of BUDDY_PRESET_IDS) {
      for (const file of readdirSync(join(ROOT, preset))) total += size(join(ROOT, preset, file))
    }
    expect(total).toBeLessThan(BUDGET_BYTES)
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
