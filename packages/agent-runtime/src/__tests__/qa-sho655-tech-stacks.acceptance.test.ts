// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance for SHO-655 — Desktop shipped no `tech-stacks/`, so every
 * project resolved its dev server to Vite.
 *
 *   bun test packages/agent-runtime/src/__tests__/qa-sho655-tech-stacks.acceptance.test.ts
 *
 * `tech-stacks-resource.test.ts` (the dev's suite) pins the helper behaviour.
 * This file pins the *outcome* the card is about, from a packaged layout and
 * from the desktop build's own wiring:
 *
 *   1. every registered stack resolves its declared dev server from
 *      `resources/tech-stacks` — `static-build` for Astro/Remotion,
 *      `metro` for Expo/React Native, unchanged `vite` for the web stacks
 *   2. a bundle missing `custom/stack.json` reproduces the reported bug
 *      exactly (null meta → PreviewManager's Vite default) and the boot
 *      warning names the stack instead of staying silent
 *   3. the packaging wiring the fix depends on is still in place: the copy +
 *      verify steps in `bundle-api.mjs`, the forge resource, and the
 *      `warnOnTechStackDrift` call at agent-runtime boot
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { TECH_STACK_REGISTRY } from '@shogo/shared-runtime'
import {
  getTechStacksBasePath,
  loadTechStackMeta,
  warnOnTechStackDrift,
} from '../workspace-defaults'

const REPO_ROOT = join(__dirname, '..', '..', '..', '..')
const SOURCE_TECH_STACKS = join(__dirname, '..', '..', 'tech-stacks')

let root: string
/** A complete `resources/` layout, built the way the desktop build does. */
let bundleDir: string
let goodStacks: string
/** The same layout with `custom/stack.json` missing — the bug's shape. */
let brokenStacks: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'qa-sho655-'))
  bundleDir = join(root, 'resources', 'bundle')
  goodStacks = join(root, 'resources', 'tech-stacks')
  brokenStacks = join(root, 'resources-incomplete', 'tech-stacks')
  mkdirSync(bundleDir, { recursive: true })
  cpSync(SOURCE_TECH_STACKS, goodStacks, { recursive: true })
  cpSync(SOURCE_TECH_STACKS, brokenStacks, { recursive: true })
  rmSync(join(brokenStacks, 'custom', 'stack.json'))
})

afterAll(() => {
  try { rmSync(root, { recursive: true, force: true }) } catch { /* best effort */ }
})

/**
 * The consequence of a null `TechStackMeta`, as `PreviewManager` applies it:
 * `loadTechStackMeta()` finding nothing leaves the declared dev server
 * undefined, and the manager's allowed set sends that to `'vite'`
 * (`preview-manager.ts`, `resolveDevServer`).
 */
function devServerFor(stackId: string, base: string): string {
  const declared = loadTechStackMeta(stackId, base)?.runtime?.devServer
  return declared === 'metro' || declared === 'vite' || declared === 'none' || declared === 'compose' || declared === 'static-build'
    ? declared
    : 'vite'
}

describe('SHO-655 AC: stacks resolve from the packaged resources/ layout', () => {
  test('the packaged layout is found from the JS bundle entry point', () => {
    expect(getTechStacksBasePath({ moduleDir: bundleDir, execPath: join(bundleDir, 'bun') })).toBe(goodStacks)
  })

  test('the packaged layout is found from the compiled binary entry point', () => {
    // `__dirname` inside a `bun build --compile` binary is the CI path, not
    // the app bundle; `process.execPath` is the binary beside `resources/`.
    expect(
      getTechStacksBasePath({
        moduleDir: '/Users/runner/work/shogo-ai/packages/agent-runtime/src',
        execPath: join(bundleDir, 'agent-runtime'),
      }),
    ).toBe(goodStacks)
  })

  test('Astro and Remotion projects get static-build, not Vite', () => {
    expect(devServerFor('custom', goodStacks)).toBe('static-build')
    expect(devServerFor('video-editor', goodStacks)).toBe('static-build')
  })

  test('Expo and React Native resolve Metro', () => {
    for (const id of ['expo-app', 'expo-three', 'react-native']) {
      expect(devServerFor(id, goodStacks)).toBe('metro')
    }
  })

  test('the Vite stacks are unchanged', () => {
    for (const id of ['react-app', 'threejs-game', 'phaser-game']) {
      expect(devServerFor(id, goodStacks)).toBe('vite')
    }
  })

  test('compose stacks keep their declared dev server', () => {
    expect(devServerFor('docker-compose', goodStacks)).toBe('compose')
  })

  test('the blank stack still loads (it declares no runtime block)', () => {
    const meta = loadTechStackMeta('none', goodStacks)
    expect(meta?.id).toBe('none')
    expect(meta?.runtime?.devServer).toBeUndefined()
  })

  test('every TECH_STACK_REGISTRY id resolves from the shipped tree', () => {
    const unresolved = Object.keys(TECH_STACK_REGISTRY).filter(
      (id) => loadTechStackMeta(id, goodStacks) === null,
    )
    expect(unresolved).toEqual([])
  })
})

describe('SHO-655 AC: an incomplete bundle is loud, not silently Vite', () => {
  test('a bundle with no custom/stack.json reproduces the reported bug', () => {
    // This is exactly what a user hit: meta null → Vite default → Publish
    // fails with "Vite is not installed in the project" on an Astro project.
    expect(loadTechStackMeta('custom', brokenStacks)).toBeNull()
    expect(devServerFor('custom', brokenStacks)).toBe('vite')
  })

  test('the boot check names the missing stack instead of staying silent', () => {
    const lines: string[] = []
    const log = { warn: (message: string) => lines.push(message) }
    const mismatches = warnOnTechStackDrift(TECH_STACK_REGISTRY, log, brokenStacks)
    expect(mismatches).toContainEqual({
      stackId: 'custom',
      reason: 'registry entry has no stack.json on disk',
    })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('custom — registry entry has no stack.json on disk')
  })

  test('a complete bundle warns about nothing', () => {
    const lines: string[] = []
    warnOnTechStackDrift(TECH_STACK_REGISTRY, { warn: (m: string) => lines.push(m) }, goodStacks)
    expect(lines).toEqual([])
  })
})

describe('SHO-655 AC: the packaging wiring that keeps the tree shipped', () => {
  const read = (relPath: string) => readFileSync(join(REPO_ROOT, relPath), 'utf-8')

  test('bundle-api.mjs copies the tree and fails the build when a stack is missing', () => {
    const src = read('apps/desktop/scripts/bundle-api.mjs')
    expect(src).toContain('copyTechStacks(')
    expect(src).toContain('assertTechStacksShipped(')
    // The artifact is cleaned with the rest of resources/, or a stale copy
    // from a previous build survives a failed copy.
    expect(src).toMatch(/ITEMS_TO_CLEAN[\s\S]*?'tech-stacks'/)
  })

  test('forge packages resources/tech-stacks', () => {
    expect(read('apps/desktop/forge.config.ts')).toContain("'./resources/tech-stacks'")
  })

  test('agent-runtime boot calls the drift check (it existed but nothing called it)', () => {
    const server = read('packages/agent-runtime/src/server.ts')
    expect(server).toContain('warnOnTechStackDrift(TECH_STACK_REGISTRY)')
  })

  test('the copied artifact is gitignored, so a stale tree is never committed', () => {
    expect(read('.gitignore')).toContain('apps/desktop/resources/tech-stacks/')
  })
})
