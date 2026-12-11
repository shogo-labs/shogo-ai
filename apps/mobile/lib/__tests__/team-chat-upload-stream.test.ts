// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-702: a file that is still on disk goes up as the raw request body, so a
 * 300 MB phone video is never read into the JS heap; only inline bytes (a small
 * image, a voice note) take the buffered multipart route.
 *
 * Run: cd apps/mobile && bun test lib/__tests__/team-chat-upload-stream.test.ts
 */
import { beforeEach, describe, expect, mock, test } from "bun:test"
import { bytesPart, type StreamPart } from "../upload-part"

interface Call {
  url: string
  method: string
  body: unknown
}

const calls: Call[] = []

// Auth and the SDK client would reach for a real server on import; the upload
// path only needs the cookie header and its own `fetch`.
mock.module("../auth-client", () => ({
  authClient: { getCookie: () => "session=test" },
}))
const domain = await import("@shogo/shared-app/domain")
mock.module("@shogo/shared-app/domain", () => ({
  ...domain,
  getSDKHttpClient: () => ({ get: async () => ({ data: {} }), post: async () => ({ data: {} }) }),
}))

const { teamChatApi } = await import("../team-chat-api")

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  calls.push({
    url: String(input),
    method: (init?.method ?? "GET").toUpperCase(),
    body: init?.body,
  })
  return new Response(JSON.stringify({ attachment: { id: "att-1" } }), {
    status: 201,
    headers: { "content-type": "application/json" },
  })
}) as typeof fetch

function streamPart(read: () => void): StreamPart {
  return {
    name: "IMG_1234.MOV",
    type: "video/quicktime",
    body: async () => {
      read()
      return new Blob([new Uint8Array(8)])
    },
  }
}

describe("teamChatApi().upload", () => {
  beforeEach(() => {
    calls.length = 0
  })

  test("a file on disk streams as the PUT body, never through bytes()", async () => {
    let bodyReads = 0

    await teamChatApi().upload("conv-1", streamPart(() => (bodyReads += 1)), {
      durationMs: 4200,
      peaks: "10 20 30",
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe("PUT")
    expect(calls[0]!.url).toContain("/conversations/conv-1/attachments?")
    expect(calls[0]!.url).toContain("name=IMG_1234.MOV")
    expect(calls[0]!.url).toContain("type=video%2Fquicktime")
    expect(calls[0]!.url).toContain("durationMs=4200")
    expect(calls[0]!.body).toBeInstanceOf(Blob)
    expect(bodyReads).toBe(1)
  })

  test("a browser File streams the same way", async () => {
    const file = new File([new Uint8Array(4)], "clip.mp4", { type: "video/mp4" })

    await teamChatApi().upload("conv-2", file)

    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe("PUT")
    expect(calls[0]!.url).toContain("name=clip.mp4")
    expect(calls[0]!.url).toContain("type=video%2Fmp4")
  })

  test("inline bytes keep the multipart route", async () => {
    await teamChatApi().upload(
      "conv-3",
      bytesPart(new Uint8Array(4), "note.m4a", "audio/mp4"),
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe("POST")
    expect(calls[0]!.url).not.toContain("?name=")
    expect(calls[0]!.body).toBeInstanceOf(FormData)
  })
})
