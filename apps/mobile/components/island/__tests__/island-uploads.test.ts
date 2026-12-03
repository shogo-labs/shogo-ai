// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-627 — the island uploads its own attachments.
 *
 * The island used to hand a path to the main process and get an 838 MB
 * `data:` URL back for a 600 MB drop. These cover the replacement: the renderer
 * streams the `File` it holds through the composer's own upload route, and the
 * turn carries a workspace reference.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { islandUploadBase, uploadIslandFiles } from "../island-uploads"

type Call = { url: string; init: RequestInit }

const calls: Call[] = []
const realFetch = globalThis.fetch

function stubFetch(response: () => Response) {
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return response()
  }) as unknown as typeof fetch
}

function uploadOk(savedPath = "files/a.bin") {
  return () =>
    new Response(JSON.stringify({ savedPath }), {
      status: 201,
      headers: { "content-type": "application/json" },
    })
}

const file = (name: string, type = "application/octet-stream", bytes = [1, 2, 3]) =>
  new File([new Uint8Array(bytes)], name, { type })

beforeEach(() => {
  calls.length = 0
})

afterEach(() => {
  globalThis.fetch = realFetch
})

describe("islandUploadBase", () => {
  test("addresses the runtime through the API's agent proxy", () => {
    expect(islandUploadBase({ projectId: "proj-1" })).toContain("/api/projects/proj-1/agent-proxy")
    expect(islandUploadBase({ workspaceId: "ws-1" })).toContain("/api/workspaces/ws-1/agent-proxy")
  })
})

describe("uploadIslandFiles", () => {
  test("streams the file itself and returns a reference, never a data URL", async () => {
    stubFetch(uploadOk())
    const dropped = file("a.bin")
    const [ref] = await uploadIslandFiles(
      [{ path: "/Users/me/a.bin", name: "a.bin", type: "application/octet-stream", size: 3, file: dropped }],
      "http://agent.test",
    )

    expect(calls).toHaveLength(1)
    expect(calls[0]!.url).toBe("http://agent.test/agent/chat/attachments?name=a.bin")
    expect(calls[0]!.init.method).toBe("PUT")
    // The body is the File, so Chromium streams it off disk.
    expect(calls[0]!.init.body).toBe(dropped as unknown as BodyInit)
    expect(ref).toMatchObject({
      name: "a.bin",
      savedPath: "files/a.bin",
      url: "http://agent.test/agent/workspace/download/files/a.bin",
    })
    // The File must not travel on: these refs go over IPC, which cannot carry one.
    expect(ref!.file).toBeUndefined()
  })

  test("does not upload an attachment that is already on the runtime", async () => {
    stubFetch(() => {
      throw new Error("must not upload twice")
    })
    const refs = await uploadIslandFiles(
      [{ path: "/Users/me/a.bin", name: "a.bin", type: "", savedPath: "files/a.bin", url: "http://agent.test/x" }],
      "http://agent.test",
    )
    expect(refs[0]).toMatchObject({ savedPath: "files/a.bin", url: "http://agent.test/x" })
  })

  test("refuses to fall back to an inline copy when there is no runtime", async () => {
    await expect(
      uploadIslandFiles([{ path: "/Users/me/a.bin", name: "a.bin", type: "", file: file("a.bin") }], null),
    ).rejects.toThrow(/no runtime/i)
  })

  test("says which file it cannot read instead of sending an empty part", async () => {
    await expect(
      uploadIslandFiles([{ path: "/Users/me/gone.bin", name: "gone.bin", type: "" }], "http://agent.test"),
    ).rejects.toThrow(/gone\.bin/)
  })

  test("surfaces the runtime's refusal", async () => {
    stubFetch(
      () =>
        new Response(JSON.stringify({ error: { message: "too big" } }), {
          status: 413,
          headers: { "content-type": "application/json" },
        }),
    )
    await expect(
      uploadIslandFiles([{ path: "/Users/me/a.bin", name: "a.bin", type: "", file: file("a.bin") }], "http://agent.test"),
    ).rejects.toThrow(/too big/)
  })
})
