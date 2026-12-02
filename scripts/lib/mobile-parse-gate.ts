// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { readFileSync } from "fs";
import { join } from "path";
import { walkSourceFiles } from "./walk-source-files";

/**
 * Source files under `root` that TypeScript cannot parse at all.
 *
 * Metro refuses the whole web bundle when one of these is in the graph, so the
 * app renders blank rather than failing visibly — and `tsc` reporting the same
 * files as "N existing diagnostics" kept a missing object-literal comma
 * looking like legacy debt (SHO-662).
 *
 * `transpileModule` reports the syntactic diagnostics only, so this is exactly
 * "did the file parse". That matters: a diagnostic-code allow-list would also
 * catch TS1117 (duplicate object keys), which the compiler reports later and
 * which does not stop a bundle.
 *
 * `typescript` is passed in because this script tree has no dependency tree of
 * its own — the caller resolves the compiler from the app it is checking.
 */
export function findUnparseableSources(
  root: string,
  typescript: typeof import("typescript"),
): string[] {
  const failures: string[] = [];
  const files = walkSourceFiles(root, { extensions: [".ts", ".tsx"] });

  for (const rel of files) {
    if (rel.endsWith(".d.ts")) continue;
    const full = join(root, rel);
    let text: string;
    try {
      text = readFileSync(full, "utf8");
    } catch {
      continue;
    }
    const parsed = typescript.transpileModule(text, {
      fileName: full,
      reportDiagnostics: true,
      compilerOptions: {
        jsx: typescript.JsxEmit.Preserve,
        target: typescript.ScriptTarget.Latest,
      },
    });
    const diagnostics = parsed.diagnostics ?? [];
    if (diagnostics.length === 0) continue;

    const source = typescript.createSourceFile(
      full,
      text,
      typescript.ScriptTarget.Latest,
      false,
    );
    for (const diagnostic of diagnostics) {
      const at =
        diagnostic.start === undefined
          ? null
          : source.getLineAndCharacterOfPosition(diagnostic.start);
      const where = at ? `${rel}(${String(at.line + 1)},${String(at.character + 1)})` : rel;
      failures.push(
        `${where}: ${typescript.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`,
      );
    }
  }

  return failures;
}
