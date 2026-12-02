// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Platform-correct "is this path inside that root?" containment checks.
 *
 * Every containment guard in this package used to open-code the test as
 * `resolved.startsWith(root + '/')`. That is wrong twice over:
 *
 *   1. On Windows `path.resolve()` returns backslash-separated paths, so the
 *      `root + '/'` prefix never matches and EVERY child path is rejected
 *      (SHOG-749). Only the root directory itself could pass, via `===`.
 *   2. A bare `startsWith(root)` without a trailing separator lets a sibling
 *      directory escape the root: `/workspace-evil` passes `startsWith('/workspace')`.
 *
 * `relative()` gets both cases right on every platform, including different
 * Windows drive letters (which yield an absolute result, not a `..` walk).
 *
 * Case sensitivity follows the filesystem: Windows and macOS are folded,
 * Linux is left alone (folding there would *widen* the guard and let
 * `/Workspace` match `/workspace`).
 */
import { existsSync, realpathSync } from 'node:fs'
import * as nodePath from 'node:path'

/** The path functions a containment check needs, from one platform's module. */
export type PathApi = Pick<typeof nodePath, 'resolve' | 'relative' | 'isAbsolute' | 'sep'>

/** True on filesystems that treat `Foo` and `foo` as the same path. */
export const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin'

/** Fold case only where the filesystem does. */
export function normalizeForCompare(p: string): string {
  return CASE_INSENSITIVE_FS ? p.toLowerCase() : p
}

/**
 * True when `candidate` is `root` itself or lives underneath it.
 *
 * Both arguments are `resolve()`d first, so relative inputs are interpreted
 * against the process cwd — pass absolute paths if that is not what you want.
 *
 * `api` is the path module to resolve with: the platform's by default, and
 * `path.win32` in a test that exercises Windows drive paths from another OS.
 */
export function isWithinRoot(
  root: string,
  candidate: string,
  api: PathApi = nodePath,
): boolean {
  const normalizedRoot = normalizeForCompare(api.resolve(root))
  const normalizedCandidate = normalizeForCompare(api.resolve(candidate))

  if (normalizedRoot === normalizedCandidate) return true

  const rel = api.relative(normalizedRoot, normalizedCandidate)

  // Empty  -> same directory (already handled, but relative() can normalise to '').
  // '..' or '..<sep>...' -> candidate is outside root.
  // Absolute -> different Windows drive / UNC share, so also outside.
  if (rel === '') return true
  if (rel === '..' || rel.startsWith('..' + api.sep)) return false
  return !api.isAbsolute(rel)
}

/** True when `candidate` is inside (or equal to) at least one of `roots`. */
export function isWithinAnyRoot(roots: readonly string[], candidate: string): boolean {
  return roots.some((root) => isWithinRoot(root, candidate))
}

/**
 * Canonicalize a path so two paths that mean the same file compare equal.
 *
 * `realpathSync` alone throws for a path that does not exist yet, which is the
 * common case for `write_file` to a new file, so we walk up to the nearest
 * existing ancestor, realpath *that*, and re-append the remainder.
 *
 * A containment check MUST canonicalize BOTH sides. A project runtime's
 * `WORKSPACE_DIR` is `<ws>/.workspace-roots/proj-<id>/<projectId>`, a symlink
 * to `<ws>/workspaces/<projectId>`, while `LINKED_FOLDERS` carries the real
 * path — comparing a raw `resolve()` of the input against a realpath'd root
 * rejects every relative path in that layout (SHO-125).
 */
export function canonicalPathSync(p: string, realpath: (target: string) => string = realpathSync): string {
  const absolute = nodePath.resolve(p)
  try {
    return realpath(absolute)
  } catch {
    let cur = absolute
    let tail = ''
    while (cur !== nodePath.dirname(cur) && !existsSync(cur)) {
      const next = nodePath.dirname(cur)
      tail = cur.slice(next.length) + tail
      cur = next
    }
    try {
      return realpath(cur) + tail
    } catch {
      return absolute
    }
  }
}

/**
 * Canonical containment: `candidate` is inside at least one of `roots` once
 * both sides are resolved through every symlink. Roots may be passed
 * raw or already canonicalized — canonicalizing an already-real path is a
 * no-op — so no caller can get this the wrong way round.
 */
export function isWithinAnyCanonicalRoot(roots: readonly string[], candidate: string): boolean {
  const canonicalCandidate = canonicalPathSync(candidate)
  return roots.some((root) => isWithinRoot(canonicalPathSync(root), canonicalCandidate))
}

/**
 * Drop duplicate roots, comparing the way the filesystem does.
 *
 * Folder-linked projects hand the same directory in twice — once as the
 * workspace dir and once via LINKED_FOLDERS — which is why "allowed roots"
 * error messages printed the same path repeatedly. Order is preserved.
 */
export function dedupeRoots(roots: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const root of roots) {
    const key = normalizeForCompare(nodePath.resolve(root))
    if (seen.has(key)) continue
    seen.add(key)
    out.push(root)
  }
  return out
}
