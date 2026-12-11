// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * One `/api/me` per boot (SHO-705): the root gate, the admin checks and
 * whats-new each asked for it, so a cold load made several round trips for one
 * answer. `loadMe()` shares one in-flight request and one cached answer.
 */

import { beforeEach, describe, expect, mock, test } from "bun:test"
import { resolve } from "node:path"

let requests = 0

const client = {
  get: async () => {
    requests += 1
    return { data: { ok: true, data: { role: "super_admin", onboardingCompleted: true } } }
  },
}

mock.module(resolve(import.meta.dir, "..", "api"), () => ({
  API_URL: "http://localhost:3000",
  createHttpClient: () => client,
}))

const { loadMe, invalidateMe } = await import("../me-cache")

beforeEach(() => {
  requests = 0
  invalidateMe()
})

describe("SHO-705 — one /api/me per boot", () => {
  test("concurrent askers share one request", async () => {
    const [a, b, c] = await Promise.all([loadMe("u1"), loadMe("u1"), loadMe("u1")])
    expect(requests).toBe(1)
    expect(a.data?.role).toBe("super_admin")
    expect(b).toBe(a)
    expect(c).toBe(a)
  })

  test("a later asker gets the cached answer without another request", async () => {
    await loadMe("u1")
    const again = await loadMe("u1")
    expect(requests).toBe(1)
    expect(again.data?.onboardingCompleted).toBe(true)
  })

  test("an ask before the session resolves shares the session's answer", async () => {
    await loadMe("u1")
    await loadMe()
    expect(requests).toBe(1)
  })

  test("a different user asks again", async () => {
    await loadMe("u1")
    await loadMe("u2")
    expect(requests).toBe(2)
  })

  test("invalidateMe drops the cached answer after a sign-out", async () => {
    await loadMe("u1")
    invalidateMe()
    await loadMe("u1")
    expect(requests).toBe(2)
  })
})
