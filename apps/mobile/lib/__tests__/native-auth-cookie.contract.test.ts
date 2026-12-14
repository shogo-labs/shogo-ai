// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-728: the contract between `@better-auth/expo` 1.7 and our SecureStore
 * wrapper, run against the REAL plugin package.
 *
 * SEC-7 (#2450) moved `@better-auth/expo` from 1.4 to 1.7. In 1.7 every cookie
 * read and write goes through `getItemAsync` / `setItemAsync` /
 * `updateItemAsync` on a managed, chunking storage adapter, and the client's
 * own `getCookie()` became async. Our wrapper only had the sync pair and ~20
 * call sites read `getCookie()` synchronously, so no cookie was ever stored and
 * the ones that were sent arrived as a Promise — the iOS 2.7.6 build could not
 * sign in at all (Sentry SHOGO-IOS-1F, `undefined is not a function`).
 *
 * Nothing caught it because the unit suite stubbed the plugin and never ran the
 * real one. This file does, in a child process: the package's `bunfig.toml`
 * preload stubs the plugin for every other suite, and a preload mock cannot be
 * undone from inside a test (Bun keeps the first registration), so the only
 * place the real package can run is a process that never loaded the preload —
 * `bun test` started from the repo root.
 *
 * The checks themselves live in
 * `lib/__tests__/fixtures/native-auth-cookie-contract.fixture.ts`.
 */
import { describe, expect, test } from "bun:test"
import { resolve } from "node:path"

const APP_ROOT = resolve(import.meta.dir, "../..")
const REPO_ROOT = resolve(APP_ROOT, "../..")
const FIXTURE = "apps/mobile/lib/__tests__/fixtures/native-auth-cookie-contract.fixture.ts"

describe("native session cookie contract (@better-auth/expo 1.7)", () => {
  test("the real plugin persists a chunked jar through our wrapper and it reads back", () => {
    const result = Bun.spawnSync({
      cmd: ["bun", "--no-env-file", "test", `./${FIXTURE}`],
      cwd: REPO_ROOT,
      env: { ...process.env, NODE_ENV: "test" },
      stdout: "pipe",
      stderr: "pipe",
    })
    const output = `${result.stdout?.toString() ?? ""}\n${result.stderr?.toString() ?? ""}`
    // The failing check names itself, so a red run points straight at the cause.
    expect(output).not.toContain("FAIL ")
    expect(result.exitCode).toBe(0)
    expect(output).toContain("all contract checks passed")
  }, 60_000)
})
