#!/usr/bin/env bun
// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Unit tests for `scripts/tech-stack-bundle.mjs` — the copy + verify steps
 * `bundle-api.mjs` runs for the `tech-stacks/` resource. Run with:
 *
 *   cd apps/desktop && bun test-tech-stack-bundle.ts
 *
 * Why this exists (SHO-655): the packaged desktop shipped no `tech-stacks/`
 * at all, so `loadTechStackMeta()` returned `null` for every stack, preview
 * fell back to Vite, and Astro/Remotion projects failed Publish with
 * "Vite is not installed in the project". A build-time check that every
 * TECH_STACK_REGISTRY id landed in `resources/tech-stacks` would have failed
 * the release instead. These tests pin that check:
 *
 *   1. the registry id reader parses the real `tech-stack-registry.ts`, and
 *      its result equals the stack.json directories in this checkout
 *   2. the reader survives quoted/bare keys, comments and multi-line entries
 *   3. the copy step ships every stack and nothing from node_modules
 *   4. a deleted stack makes the assertion throw, naming that id
 *   5. a registry entry with no directory in the repo throws too
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  assertTechStacksShipped,
  copyTechStacks,
  missingStackIds,
  readRegistryStackIds,
  stackIdsOnDisk,
} from './scripts/tech-stack-bundle.mjs'

let passed = 0
let failed = 0

function ok(name: string): void {
  passed++
  console.log(`  \x1b[32m✓\x1b[0m ${name}`)
}
function bad(name: string, detail?: unknown): void {
  failed++
  console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? `\n      ${String(detail)}` : ''}`)
}
function assertTrue(name: string, cond: boolean, detail?: unknown): void {
  if (cond) ok(name)
  else bad(name, detail)
}
function assertThrows(name: string, fn: () => unknown, expected: RegExp): void {
  try {
    fn()
    bad(name, 'expected a throw, got none')
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    assertTrue(name, expected.test(message), message)
  }
}

const REPO_ROOT = path.resolve(__dirname, '..', '..')
const REGISTRY_PATH = path.join(REPO_ROOT, 'packages', 'core', 'src', 'tech-stack-registry.ts')
const SOURCE_DIR = path.join(REPO_ROOT, 'packages', 'agent-runtime', 'tech-stacks')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'sho-655-'))

function cleanup(): void {
  try {
    fs.rmSync(scratch, { recursive: true, force: true })
  } catch { /* best effort */ }
}

console.log('tech-stack-bundle (SHO-655)')

// --- 1. the reader against the real registry -------------------------------
const registrySource = fs.readFileSync(REGISTRY_PATH, 'utf-8')
const ids = readRegistryStackIds(registrySource)
assertTrue('reads a non-empty id list from TECH_STACK_REGISTRY', ids.length > 0, `got ${JSON.stringify(ids)}`)
for (const id of ['custom', 'video-editor', 'expo-app', 'react-app']) {
  assertTrue(`registry ids include ${id} (quoted and bare keys both parse)`, ids.includes(id), ids.join(','))
}
assertTrue(
  'registry ids equal the stack.json directories on disk (no drift, no parser miss)',
  JSON.stringify(ids.slice().sort()) === JSON.stringify(stackIdsOnDisk(SOURCE_DIR)),
  `registry=${ids.sort().join(',')} disk=${stackIdsOnDisk(SOURCE_DIR).join(',')}`,
)

// --- 2. the reader on a synthetic fixture ---------------------------------
const fixture = [
  'export const TECH_STACK_REGISTRY: Record<string, Entry> = {',
  "  // a comment with a { brace",
  "  'one': { id: 'one', target: 'web' },",
  '  two: {',
  "    id: 'two',",
  "    target: 'mobile',",
  "    ports: [{ port: 8000, protocol: 'http' }],",
  '  },',
  '  /* block comment: three: {} */',
  "  'three-four': { id: 'three-four', nested: { deep: 'x:y' } },",
  '}',
  '',
  'export function unrelated() { return { nope: 1 } }',
].join('\n')
assertTrue(
  'parses top-level keys only, skipping comments and nested objects',
  JSON.stringify(readRegistryStackIds(fixture)) === JSON.stringify(['one', 'two', 'three-four']),
  JSON.stringify(readRegistryStackIds(fixture)),
)
assertTrue('returns [] for a file without the registry', readRegistryStackIds('export const x = 1').length === 0)

// --- 3-5. copy + verify ---------------------------------------------------
const dest = path.join(scratch, 'resources', 'tech-stacks')
const copied = copyTechStacks(SOURCE_DIR, dest)
assertTrue('copy ships every stack that has a stack.json', copied.length === stackIdsOnDisk(SOURCE_DIR).length,
  `${copied.length} copied vs ${stackIdsOnDisk(SOURCE_DIR).length} in source`)
assertTrue('copy includes the custom (Astro/Remotion) stack', fs.existsSync(path.join(dest, 'custom', 'stack.json')))
assertTrue('copy skips node_modules', !fs.existsSync(path.join(dest, 'node_modules')))

assertTrue(
  'a complete copy passes the assertion',
  assertTechStacksShipped({ sourceDir: SOURCE_DIR, destDir: dest, registryPath: REGISTRY_PATH }).length === ids.length,
)

fs.rmSync(path.join(dest, 'custom', 'stack.json'))
assertTrue(
  'a deleted stack.json is reported by id',
  JSON.stringify(missingStackIds(dest, ids)) === JSON.stringify(['custom']),
  JSON.stringify(missingStackIds(dest, ids)),
)
assertThrows(
  'the assertion fails the build and names the missing id',
  () => assertTechStacksShipped({ sourceDir: SOURCE_DIR, destDir: dest, registryPath: REGISTRY_PATH }),
  /missing custom in/,
)

assertThrows(
  'a registry id with no directory in the repo fails too',
  () =>
    assertTechStacksShipped({
      sourceDir: SOURCE_DIR,
      destDir: dest,
      registryPath: path.join(scratch, 'registry.ts'),
    }),
  /ENOENT|no such file/i,
)
fs.writeFileSync(
  path.join(scratch, 'registry.ts'),
  "export const TECH_STACK_REGISTRY = { 'ghost-stack': { id: 'ghost-stack' } }",
)
assertThrows(
  'registry entries without a stack.json in the tree are named',
  () => assertTechStacksShipped({ sourceDir: SOURCE_DIR, destDir: dest, registryPath: path.join(scratch, 'registry.ts') }),
  /ghost-stack/,
)

console.log(failed === 0 ? `\n✅ ${passed} passed` : `\n❌ ${failed} failed, ${passed} passed`)
cleanup()
process.exit(failed === 0 ? 0 : 1)
