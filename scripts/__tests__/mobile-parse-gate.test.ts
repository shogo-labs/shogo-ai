// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Regression coverage for `scripts/lib/mobile-parse-gate.ts`.
 *
 * The gate exists because `scripts/run-mobile-typecheck.ts` only blocked
 * TS2304/TS2552, so a file that TypeScript could not parse at all still
 * printed "passed" — and Metro then refused the whole web bundle, leaving a
 * blank app (SHO-662 shipped exactly that: an object-literal comma dropped
 * between two methods in `lib/api.ts`, and a JSX ternary branch holding two
 * sibling nodes). What has to stay true:
 *
 *   1. A file that does not parse is reported with its path, line and column.
 *
 *   2. A file that parses is not reported, even when the compiler would warn
 *      about it later — TS1117 duplicate object keys are grammar diagnostics
 *      that `transpileModule` does not raise and that do not stop a bundle.
 *
 *   3. `.d.ts` files are skipped: declaration files legitimately fail a
 *      syntactic transpile and never reach the bundle.
 *
 *   4. The walker's own skips hold, so `node_modules` and build output cannot
 *      turn the gate red on generated code.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findUnparseableSources } from "../lib/mobile-parse-gate";

const require = createRequire(import.meta.url);
const typescript = require("typescript") as typeof import("typescript");

const dirs: string[] = [];

function fixture(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "mobile-parse-gate-"));
  dirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("findUnparseableSources", () => {
  test("reports a missing comma between two object members", () => {
    const dir = fixture({
      "lib/api.ts": [
        "export const api = {",
        "  async completeOnboarding() {",
        "    return 1",
        "  }",
        "  async clearOnboardingIntent() {",
        "    return 2",
        "  },",
        "}",
        "",
      ].join("\n"),
    });

    const failures = findUnparseableSources(dir, typescript);

    expect(failures).toHaveLength(1);
    // TypeScript blames the member after the missing comma, which is why the
    // real defect surfaced at the line of `clearOnboardingIntent`.
    expect(failures[0]).toStartWith("lib/api.ts(5,3)");
    expect(failures[0]).toContain("',' expected");
  });

  test("reports a JSX ternary branch holding two sibling nodes", () => {
    const dir = fixture({
      "components/Panel.tsx": [
        "export const Panel = ({ show }: { show: boolean }) => (",
        "  <>{show ? (",
        "    <View />",
        "    <Text />",
        "  ) : null}</>",
        ")",
        "",
      ].join("\n"),
    });

    const failures = findUnparseableSources(dir, typescript);

    expect(failures.length).toBeGreaterThan(0);
    expect(failures[0]).toStartWith("components/Panel.tsx(");
  });

  test("passes a file that parses, including duplicate object keys", () => {
    const dir = fixture({
      "lib/duplicate-keys.ts": "export const options = { retries: 1, retries: 2 };\n",
      "components/Ok.tsx": "export const Ok = () => <View />;\n",
    });

    expect(findUnparseableSources(dir, typescript)).toEqual([]);
  });

  test("skips declaration files and generated trees", () => {
    const dir = fixture({
      "types/broken.d.ts": "declare const x: {\n  a: 1\n  b: 2,\n};\n",
      "node_modules/pkg/index.ts": "export const x = {\n  a: 1\n  b: 2,\n};\n",
      "dist/bundle.ts": "export const y = {\n  a: 1\n  b: 2,\n};\n",
      "lib/ok.ts": "export const ok = 1;\n",
    });

    expect(findUnparseableSources(dir, typescript)).toEqual([]);
  });
});
