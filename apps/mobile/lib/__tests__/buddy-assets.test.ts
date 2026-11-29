// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, test } from 'bun:test'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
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

  test('the require map covers exactly the files on disk', () => {
    const map = readFileSync(MAP_FILE, 'utf8')
    for (const preset of BUDDY_PRESET_IDS) {
      for (const anim of BUDDY_ANIMS) {
        expect(map).toContain(`require("../../assets/buddy/${preset}/${anim}.webp")`)
      }
      expect(map).toContain(`require("../../assets/buddy/${preset}/still.webp")`)
      expect(map).toContain(`require("../../assets/buddy/${preset}/avatar.webp")`)
    }
  })
})
