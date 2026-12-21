// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-702: a file that is still on disk goes up through the upload task, which
 * streams it from its path. Neither `bytes()` nor a `File` body can carry a
 * 300 MB phone video — the native global `fetch` is `expo/fetch`, which turns
 * every Blob-like into a `Uint8Array` before the request starts — so the native
 * path must not touch global fetch at all. Only inline bytes (a small image, a
 * voice note) take the buffered multipart route.
 *
 * Run: cd apps/mobile && bun test lib/__tests__/team-chat-upload-stream.test.ts
 */
import { beforeEach, describe, expect, mock, test } from "bun:test"
import { bytesPart, localFileStream } from "../upload-part"

interface FetchCall {
  url: string
  method: string
  body: unknown
}

interface TaskCall {
  url: string
  uri: string
  httpMethod: string
  contentType: string
  headers: Record<string, string>
}

const fetches: FetchCall[] = []
const tasks: TaskCall[] = []
let taskStatus = 201
let taskBody = JSON.stringify({ attachment: { id: "att-1" } })

// Auth and the SDK client would reach for a real server on import; the upload
// path only needs the cookie header and its own transports.
mock.module("../auth-client", () => ({
  authClient: { getCookie: () => "session=test" },
  nativeSessionCookie: () => "session=test",
}))
const domain = await import("@shogo/shared-app/domain")
mock.module("@shogo/shared-app/domain", () => ({
  ...domain,
  getSDKHttpClient: () => ({ get: async () => ({ data: {} }), post: async () => ({ data: {} }) }),
}))

// The native transport: streams a file from its path, never from JS bytes.
mock.module("../native-file-upload", () => ({
  putFileFromDisk: async (
    url: string,
    uri: string,
    contentType: string,
    headers: Record<string, string>,
  ) => {
    tasks.push({ url, uri, httpMethod: "PUT", contentType, headers })
    return { status: taskStatus, body: taskBody }
  },
}))

const { teamChatApi } = await import("../team-chat-api")

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  fetches.push({
    url: String(input),
    method: (init?.method ?? "GET").toUpperCase(),
    body: init?.body,
  })
  return new Response(JSON.stringify({ attachment: { id: "att-1" } }), {
    status: 201,
    headers: { "content-type": "application/json" },
  })
}) as typeof fetch

const DISK_CLIP = localFileStream("file:///photos/IMG_1234.MOV", "IMG_1234.MOV", "video/quicktime")

describe("teamChatApi().upload", () => {
  beforeEach(() => {
    fetches.length = 0
    tasks.length = 0
    taskStatus = 201
    taskBody = JSON.stringify({ attachment: { id: "att-1" } })
  })

  test("a file on disk goes through the upload task, never through global fetch", async () => {
    await teamChatApi().upload("conv-1", DISK_CLIP, { durationMs: 4200, peaks: "10 20 30" })

    expect(fetches).toHaveLength(0)
    expect(tasks).toHaveLength(1)
    expect(tasks[0]!.uri).toBe("file:///photos/IMG_1234.MOV")
    expect(tasks[0]!.httpMethod).toBe("PUT")
    // The file goes up by path: nothing read it into this process.
    expect(tasks[0]!.contentType).toBe("video/quicktime")
    expect(tasks[0]!.url).toContain("/conversations/conv-1/attachments?")
    expect(tasks[0]!.url).toContain("name=IMG_1234.MOV")
    expect(tasks[0]!.url).toContain("type=video%2Fquicktime")
    expect(tasks[0]!.url).toContain("durationMs=4200")
    expect(tasks[0]!.headers).toEqual({})
  })

  test("the upload task's 201 body is the attachment", async () => {
    taskBody = JSON.stringify({ attachment: { id: "att-9", name: "IMG_1234.MOV" } })

    const attachment = await teamChatApi().upload("conv-1", DISK_CLIP)

    expect(attachment).toMatchObject({ id: "att-9", name: "IMG_1234.MOV" })
  })

  test("a refused upload task carries the server's message", async () => {
    taskStatus = 413
    taskBody = JSON.stringify({ error: { message: "Files are limited to 500 MB" } })

    await expect(teamChatApi().upload("conv-1", DISK_CLIP)).rejects.toThrow(
      "Files are limited to 500 MB",
    )
  })

  test("a browser File still streams as the PUT body", async () => {
    const file = new File([new Uint8Array(4)], "clip.mp4", { type: "video/mp4" })

    await teamChatApi().upload("conv-2", file)

    expect(tasks).toHaveLength(0)
    expect(fetches).toHaveLength(1)
    expect(fetches[0]!.method).toBe("PUT")
    expect(fetches[0]!.url).toContain("name=clip.mp4")
    expect(fetches[0]!.url).toContain("type=video%2Fmp4")
  })

  test("inline bytes keep the multipart route", async () => {
    await teamChatApi().upload(
      "conv-3",
      bytesPart(new Uint8Array(4), "note.m4a", "audio/mp4"),
    )

    expect(tasks).toHaveLength(0)
    expect(fetches).toHaveLength(1)
    expect(fetches[0]!.method).toBe("POST")
    expect(fetches[0]!.url).not.toContain("?name=")
    expect(fetches[0]!.body).toBeInstanceOf(FormData)
  })
})
