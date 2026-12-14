// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-728: one way to read the session cookie on native.
 *
 * `authClient.getCookie()` is the plugin's, and `@better-auth/expo` 1.7 made it
 * async. Twenty synchronous callers kept working only because nobody noticed a
 * Promise was being put in a `Cookie` header — `expo/fetch` then threw
 * `ArgumentCastException: The 2nd argument cannot be cast to type
 * NativeRequestInit`, and no cookie was ever stored. Typecheck could not see it
 * because the callers went through `(authClient as any)`.
 *
 * So the accessor lives in `lib/auth-client.ts` (`nativeSessionCookie()`) and
 * nowhere else may reach for the plugin's own reader. This test fails the
 * moment a caller reintroduces `authClient.getCookie`, which is the only thing
 * that would have caught the next upgrade.
 *
 *   cd apps/mobile && bun test lib/__tests__/auth-cookie-single-accessor.guard.test.ts
 */
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, resolve } from "node:path"

const APP_ROOT = resolve(import.meta.dir, "../..")
const ALLOWED = new Set(["lib/auth-client.ts"])
const SKIP_DIRS = new Set(["node_modules", ".expo", "ios", "android", "dist", "build", "coverage", "__tests__"])
const SOURCE = /\.(ts|tsx)$/

/** `authClient.getCookie`, `(authClient as any).getCookie?.()`, `authClient["getCookie"]`. */
const COOKIE_READ = /authClient(?:[^;\n]{0,80}?)?\s*(?:\?\.|\.)\s*getCookie\b|\bauthClient\s*\[\s*["']getCookie["']\s*\]/

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry)) continue
    const full = join(dir, entry)
    const stat = statSync(full)
    if (stat.isDirectory()) sourceFiles(full, out)
    else if (SOURCE.test(entry)) out.push(full)
  }
  return out
}

describe("the session cookie has one reader", () => {
  test("no source file outside lib/auth-client.ts reads authClient.getCookie", () => {
    const offenders = sourceFiles(APP_ROOT)
      .filter((file) => !ALLOWED.has(relative(APP_ROOT, file).split("\\").join("/")))
      .filter((file) => COOKIE_READ.test(readFileSync(file, "utf8")))
      .map((file) => relative(APP_ROOT, file))

    expect(offenders).toEqual([])
  })

  test("the scan actually sees the tree it is guarding", () => {
    // A guard test that walks an empty directory passes forever.
    const files = sourceFiles(APP_ROOT).map((file) => relative(APP_ROOT, file))
    expect(files.length).toBeGreaterThan(500)
    expect(files).toContain("lib/auth-client.ts")
  })
})
