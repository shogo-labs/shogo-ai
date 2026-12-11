// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-702: the app and the API must enforce the same file ceiling. They did
 * not — agent chat advertised 500 MB while the API refused anything over 50 MB,
 * so a pick that looked fine failed at upload time with no way to tell why.
 *
 * The API constant cannot be imported across the package boundary, so it is
 * read out of the source, the way the request-body-limit test reads the
 * server's `bodyLimit` numbers.
 *
 * Run: cd apps/mobile && bun test lib/__tests__/upload-limit-parity.test.ts
 */
import { describe, expect, test } from "bun:test"
import { readFileSync } from "fs"
import { join } from "path"
import { CLIENT_ATTACHMENT_LIMIT, clientUploadLimit } from "../upload-limits"

const MB = 1024 * 1024

function apiCeiling(): number {
  const source = readFileSync(
    join(import.meta.dir, "../../../api/src/lib/conversation-files.ts"),
    "utf8",
  )
  const match = source.match(/export const MAX_ATTACHMENT_BYTES = ([0-9*\s]+)$/m)
  if (!match) throw new Error("MAX_ATTACHMENT_BYTES not found in the API sources")
  return match[1]!.split("*").map((n) => Number(n.trim())).reduce((a, b) => a * b, 1)
}

describe("SHO-702 — one ceiling for the app and the API", () => {
  test("both sides say 500 MB", () => {
    expect(CLIENT_ATTACHMENT_LIMIT).toBe(500 * MB)
    expect(apiCeiling()).toBe(CLIENT_ATTACHMENT_LIMIT)
  })

  test("both composers use it", () => {
    expect(clientUploadLimit("team-chat")).toBe(CLIENT_ATTACHMENT_LIMIT)
    expect(clientUploadLimit("agent-chat")).toBe(CLIENT_ATTACHMENT_LIMIT)
  })
})
