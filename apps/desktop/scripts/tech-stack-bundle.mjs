// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Build-time plumbing for the `tech-stacks/` resource, split out of
 * `bundle-api.mjs` so it can be unit-tested without running the whole
 * desktop bundle (same shape as `run-sync-web.mjs`).
 *
 * Why it exists (SHO-655): the packaged desktop never copied
 * `packages/agent-runtime/tech-stacks` into `resources/`, so
 * `loadTechStackMeta()` returned `null` for every stack and
 * `PreviewManager.resolveDevServer()` fell back to `vite`. Astro and
 * Remotion projects (both `runtime.devServer: "static-build"`) then failed
 * Publish with `Vite is not installed in the project`, and Expo stacks
 * resolved to Vite instead of Metro.
 *
 * `copyTechStacks()` ships the tree; `assertTechStacksShipped()` fails the
 * build when any `TECH_STACK_REGISTRY` id did not arrive, which is the part
 * that would have caught the bug at release time instead of in a user's
 * Publish dialog.
 */
import { cpSync as realCpSync, existsSync as realExistsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'

/**
 * Ids declared in `TECH_STACK_REGISTRY` (packages/core/src/tech-stack-registry.ts),
 * read from source because `bundle-api.mjs` runs under plain `node` and
 * cannot import TypeScript.
 *
 * Deliberately a small scanner rather than a regex over one line style: it
 * tracks brace depth and skips strings/comments, so it survives reformatting
 * (quoted or bare keys, one entry per line or many). The unit test pins the
 * parsed set against the stack.json directories in this repo, which
 * `tech-stack-seed-smoke.test.ts` already holds equal to the registry.
 */
export function readRegistryStackIds(source) {
  const declStart = source.search(/export\s+const\s+TECH_STACK_REGISTRY\b/)
  if (declStart === -1) return []
  const bodyStart = source.indexOf('{', declStart)
  if (bodyStart === -1) return []

  const ids = []
  let depth = 0
  let i = bodyStart
  while (i < source.length) {
    const ch = source[i]
    if (ch === '/' && source[i + 1] === '/') {
      const eol = source.indexOf('\n', i)
      if (eol === -1) break
      i = eol + 1
      continue
    }
    if (ch === '/' && source[i + 1] === '*') {
      const end = source.indexOf('*/', i + 2)
      if (end === -1) break
      i = end + 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const end = endOfString(source, i)
      if (depth === 1) {
        const key = source.slice(i + 1, end)
        if (/^[A-Za-z0-9_-]+$/.test(key) && isKeyPosition(source, end + 1)) ids.push(key)
      }
      i = end + 1
      continue
    }
    if (ch === '{' || ch === '[' || ch === '(') depth++
    else if (ch === '}' || ch === ']' || ch === ')') {
      depth--
      if (depth === 0) break
    } else if (depth === 1 && /[A-Za-z_$]/.test(ch)) {
      let j = i
      while (j < source.length && /[A-Za-z0-9_$]/.test(source[j])) j++
      if (isKeyPosition(source, j)) ids.push(source.slice(i, j))
      i = j
      continue
    }
    i++
  }
  return ids
}

function endOfString(source, start) {
  const quote = source[start]
  let i = start + 1
  while (i < source.length) {
    if (source[i] === '\\') {
      i += 2
      continue
    }
    if (source[i] === quote) return i
    i++
  }
  return source.length - 1
}

function isKeyPosition(source, from) {
  let j = from
  while (j < source.length && /\s/.test(source[j])) j++
  return source[j] === ':'
}

/** Every `tech-stacks/<id>/stack.json` present under `dir`, sorted. */
export function stackIdsOnDisk(dir, exists = realExistsSync) {
  if (!exists(dir)) return []
  let entries = []
  try {
    entries = readdirSync(dir)
  } catch {
    return []
  }
  const ids = entries.filter((entry) => exists(path.join(dir, entry, 'stack.json')))
  return ids.sort()
}

/**
 * Copy the runtime's `tech-stacks/` tree into `resources/`, minus any VCS or
 * installed-dependency noise. Returns the ids that landed.
 */
export function copyTechStacks(sourceDir, destDir, { cpSync = realCpSync, exists = realExistsSync } = {}) {
  if (!exists(sourceDir)) return []
  cpSync(sourceDir, destDir, {
    recursive: true,
    filter: (src) => !src.includes('node_modules') && !src.includes(`${path.sep}.git`),
  })
  return stackIdsOnDisk(destDir, exists)
}

/**
 * Ids in `expectedIds` with no `stack.json` in the bundle. Empty means the
 * resource is complete.
 */
export function missingStackIds(destDir, expectedIds, { exists = realExistsSync } = {}) {
  return expectedIds.filter((id) => !exists(path.join(destDir, id, 'stack.json')))
}

/**
 * Fail the desktop build when a registered stack did not ship. Throws an
 * Error naming every missing id so the CI log says which one, instead of
 * shipping a bundle whose Publish path breaks for that stack.
 */
export function assertTechStacksShipped({
  sourceDir,
  destDir,
  registryPath,
  exists = realExistsSync,
}) {
  const expectedIds = readRegistryStackIds(readFileSync(registryPath, 'utf-8'))
  if (expectedIds.length === 0) {
    throw new Error(
      `[bundle-api] could not read any stack ids from ${registryPath} — refusing to ship an unverified tech-stacks resource.`,
    )
  }
  const onDisk = stackIdsOnDisk(sourceDir, exists)
  const notInRepo = expectedIds.filter((id) => !onDisk.includes(id))
  if (notInRepo.length > 0) {
    throw new Error(
      `[bundle-api] TECH_STACK_REGISTRY lists ${notInRepo.join(', ')} but ` +
        `${sourceDir} has no matching stack.json — the registry or the tree is out of date.`,
    )
  }
  const missing = missingStackIds(destDir, expectedIds, { exists })
  if (missing.length > 0) {
    throw new Error(
      `[bundle-api] tech-stacks resource is incomplete: missing ${missing.join(', ')} in ${destDir}. ` +
        `Every id in TECH_STACK_REGISTRY must ship or projects on that stack cannot preview or publish.`,
    )
  }
  return expectedIds
}
