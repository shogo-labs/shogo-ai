// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Tech-stacks resource resolution + the boot-time drift warning (SHO-655).
 *
 *   bun test packages/agent-runtime/src/__tests__/tech-stacks-resource.test.ts
 *
 * `getTechStacksBasePath()` used to only look beside `__dirname`, which is
 * correct for Cloud and for the Desktop JS bundle but not for the
 * `bun build --compile` binary the Desktop actually ships — there `__dirname`
 * is the CI build path. Combined with `apps/desktop/scripts/bundle-api.mjs`
 * never copying the tree, every stack resolved to `null` and the preview fell
 * back to Vite, so Astro/Remotion projects could not preview or publish.
 *
 * These tests build the *real* packaged layout under a temp dir
 * (`resources/bundle/` + `resources/tech-stacks/`, copied from this checkout)
 * and assert the runtime resolves it from both entry points.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { TECH_STACK_REGISTRY } from '@shogo/shared-runtime'
import {
  getTechStacksBasePath,
  listTechStacks,
  loadTechStackMeta,
  validateTechStackRegistry,
  warnOnTechStackDrift,
} from '../workspace-defaults'

const SOURCE_TECH_STACKS = join(__dirname, '..', '..', 'tech-stacks')

let root: string
let resourcesTechStacks: string
let moduleDir: string

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'sho-655-stacks-'))
  moduleDir = join(root, 'resources', 'bundle')
  resourcesTechStacks = join(root, 'resources', 'tech-stacks')
  mkdirSync(moduleDir, { recursive: true })
  cpSync(SOURCE_TECH_STACKS, resourcesTechStacks, { recursive: true })
})

afterAll(() => {
  try { rmSync(root, { recursive: true, force: true }) } catch {}
})

describe('getTechStacksBasePath', () => {
  test('JS bundle layout: resources/bundle/agent-runtime.js → resources/tech-stacks', () => {
    expect(getTechStacksBasePath({ moduleDir })).toBe(resourcesTechStacks)
  })

  test('compiled binary: __dirname is a build-machine path, process.execPath is the runtime', () => {
    const base = getTechStacksBasePath({
      moduleDir: '/Users/runner/work/shogo-ai/packages/agent-runtime/src',
      execPath: join(moduleDir, 'agent-runtime'),
    })
    expect(base).toBe(resourcesTechStacks)
  })

  test('falls back to the sibling layout when neither exists', () => {
    expect(
      getTechStacksBasePath({
        moduleDir: join(root, 'nowhere', 'bundle'),
        execPath: join(root, 'nowhere', 'bundle', 'agent-runtime'),
      }),
    ).toBe(join(root, 'nowhere', 'tech-stacks'))
  })

  test('names a real path, not Bun’s virtual FS, when nothing is found in a compiled binary', () => {
    // Inside `bun build --compile` __dirname is the in-memory bundle root.
    expect(
      getTechStacksBasePath({ moduleDir: '/$bunfs', execPath: join(root, 'app', 'bundle', 'agent-runtime') }),
    ).toBe(join(root, 'app', 'tech-stacks'))
  })

  test('source tree still resolves (dev + Cloud)', () => {
    expect(getTechStacksBasePath()).toBe(SOURCE_TECH_STACKS)
    expect(loadTechStackMeta('custom')?.runtime?.devServer).toBe('static-build')
  })
})

describe('resolving stacks from the packaged layout', () => {
  test('custom resolves static-build, so Astro/Remotion stop falling back to Vite', () => {
    expect(loadTechStackMeta('custom', resourcesTechStacks)?.runtime?.devServer).toBe('static-build')
  })

  test('video-editor (Remotion) resolves static-build', () => {
    expect(loadTechStackMeta('video-editor', resourcesTechStacks)?.runtime?.devServer).toBe('static-build')
  })

  test('listTechStacks reads every stack that shipped', () => {
    const ids = listTechStacks(resourcesTechStacks).map((s) => s.id).sort()
    expect(ids).toEqual(Object.keys(TECH_STACK_REGISTRY).sort())
  })

  test('a complete bundle reports no registry drift', () => {
    expect(validateTechStackRegistry(TECH_STACK_REGISTRY, resourcesTechStacks)).toEqual([])
  })
})

describe('warnOnTechStackDrift', () => {
  function captureLog() {
    const lines: string[] = []
    return { lines, log: { warn: (message: string) => lines.push(message) } }
  }

  test('a shipped bundle stays quiet', () => {
    const { lines, log } = captureLog()
    expect(warnOnTechStackDrift(TECH_STACK_REGISTRY, log, resourcesTechStacks)).toEqual([])
    expect(lines).toEqual([])
  })

  test('a missing directory names the resolved path and never throws', () => {
    const { lines, log } = captureLog()
    const missing = join(root, 'resources', 'no-tech-stacks')
    expect(warnOnTechStackDrift(TECH_STACK_REGISTRY, log, missing)).toEqual([])
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain(missing)
    expect(lines[0]).toContain('not found or empty')
    expect(lines[0]).toContain(`${Object.keys(TECH_STACK_REGISTRY).length} stack(s)`)
  })

  test('an empty directory is treated like a missing one', () => {
    const { lines, log } = captureLog()
    const empty = join(root, 'resources', 'empty-tech-stacks')
    mkdirSync(empty, { recursive: true })
    warnOnTechStackDrift(TECH_STACK_REGISTRY, log, empty)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('not found or empty')
  })

  test('stack-level drift is reported by id and reason', () => {
    const { lines, log } = captureLog()
    const registry = { ...TECH_STACK_REGISTRY } as Record<string, any>
    delete registry.custom
    const mismatches = warnOnTechStackDrift(registry, log, resourcesTechStacks)
    expect(mismatches.some((m) => m.stackId === 'custom')).toBe(true)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toContain('custom — missing from TECH_STACK_REGISTRY')
  })

  test('a registry entry with no stack.json on disk is drifted too', () => {
    const { lines, log } = captureLog()
    const registry = {
      ...TECH_STACK_REGISTRY,
      'phantom-stack': { id: 'phantom-stack', target: 'web' as const },
    }
    const mismatches = warnOnTechStackDrift(registry, log, resourcesTechStacks)
    expect(mismatches).toContainEqual({
      stackId: 'phantom-stack',
      reason: 'registry entry has no stack.json on disk',
    })
    expect(lines[0]).toContain('phantom-stack — registry entry has no stack.json on disk')
  })

  test('a malformed stack.json is skipped rather than fatal', () => {
    const { log } = captureLog()
    const broken = join(root, 'resources', 'broken-tech-stacks')
    mkdirSync(join(broken, 'custom'), { recursive: true })
    writeFileSync(join(broken, 'custom', 'stack.json'), '{ not json')
    expect(() => warnOnTechStackDrift(TECH_STACK_REGISTRY, log, broken)).not.toThrow()
  })
})
