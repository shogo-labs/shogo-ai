// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-702: the app and the API must enforce the same file ceiling.
 *
 * Two numbers, one source each:
 *  - team chat / conversation files: the API's body ceiling (`MAX_ATTACHMENT_BYTES`),
 *    plan-independent, and the client mirrors it as `CLIENT_ATTACHMENT_LIMIT`;
 *  - agent chat: the plan entitlement (100 MB free / 500 MB paid, SHO-370), which
 *    the API resolves per workspace and the client reads from the billing
 *    response. The client has no constant for it on purpose (SHO-702 blocker:
 *    a 500 MB constant here told a free workspace a size its runtime refuses).
 *
 * The API constants cannot be imported across the package boundary, so they are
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

function apiConstant(file: string, name: string): number {
  const source = readFileSync(join(import.meta.dir, "../../../api/src", file), "utf8")
  const match = source.match(new RegExp(`export const ${name} = ([0-9*\\s]+)$`, "m"))
  if (!match) throw new Error(`${name} not found in apps/api/src/${file}`)
  return match[1]!.split("*").map((n) => Number(n.trim())).reduce((a, b) => a * b, 1)
}

describe("SHO-702 — one ceiling per route, never a client invention", () => {
  test("team chat mirrors the API's 500 MB conversation-file ceiling", () => {
    expect(CLIENT_ATTACHMENT_LIMIT).toBe(500 * MB)
    expect(apiConstant("lib/conversation-files.ts", "MAX_ATTACHMENT_BYTES")).toBe(
      CLIENT_ATTACHMENT_LIMIT,
    )
    expect(clientUploadLimit("team-chat")).toBe(CLIENT_ATTACHMENT_LIMIT)
  })

  test("agent chat's cap is the API's plan entitlement, not a client constant", () => {
    // The numbers the proxy and the runtime enforce (apps/api/src/config/usage-plans.ts).
    expect(apiConstant("config/usage-plans.ts", "FREE_CHAT_ATTACHMENT_BYTES")).toBe(100 * MB)
    expect(apiConstant("config/usage-plans.ts", "PAID_CHAT_ATTACHMENT_BYTES")).toBe(500 * MB)
    // The paid entitlement is the same 500 MB body ceiling; free is smaller, so
    // the client must not carry a number of its own for either.
    expect(apiConstant("config/usage-plans.ts", "PAID_CHAT_ATTACHMENT_BYTES")).toBe(
      CLIENT_ATTACHMENT_LIMIT,
    )
    expect(clientUploadLimit("agent-chat")).toBeUndefined()
  })
})
