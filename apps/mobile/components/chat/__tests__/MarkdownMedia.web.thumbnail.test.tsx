// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * An `![](path)` image in a reply paints a 640 px preview, and the full-screen
 * viewer still opens the original (SHO-620).
 *
 * A resumed chat used to download every one of these at full size — a
 * `generate_image` output is a 2048 px PNG — and the viewer shared that same
 * object URL, so there was no way to see the real file either.
 */

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { fireEvent, render, waitFor } from "@testing-library/react"
import { createElement } from "react"
import { installAgentFetchMock } from "../../../test/helpers/mockAgentFetch"

const AGENT_URL = "https://api.example.com/api/projects/p1/agent-proxy"
const WORKSPACE_PATH = "files/generated/a.png"
const ORIGINAL_URL = `${AGENT_URL}/agent/workspace/download/${WORKSPACE_PATH}`

const fetchCalls: string[] = []
let respond: (uri: string) => Response = () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })

installAgentFetchMock(async (input) => {
  const uri = String(input)
  fetchCalls.push(uri)
  return respond(uri)
})

mock.module("../../lib/auth-client", () => ({
  authClient: { getCookie: () => null },
  nativeSessionCookie: () => null,
}))
mock.module("../ChatContext", () => ({
  useChatContextSafe: () => ({ agentUrl: AGENT_URL }),
}))
mock.module("@shogo/shared-ui/primitives", () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(" "),
}))
// The viewer is loaded lazily; this spec only records what URL it is handed.
mock.module("../ImagePreviewModal", () => ({
  ImagePreviewModal: ({ url }: { url: string }) =>
    createElement("div", { "data-testid": "image-viewer", "data-url": url }),
  ChatImageContextMenu: () => null,
}))

const { configureNearViewport, resetNearViewport } = await import("../../../lib/near-viewport")
const { resetAgentImageCache } = await import("../../../lib/agent-image-source")
const { MarkdownMedia } = await import("../MarkdownMedia.web")
const { imageSrcHref } = await import("../file-links")

configureNearViewport({ fallbackMs: 0 })
afterAll(() => resetNearViewport())

let objectUrlSeq = 0
beforeEach(() => {
  resetAgentImageCache()
  fetchCalls.length = 0
  respond = () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })
  objectUrlSeq = 0
  ;(globalThis as any).URL.createObjectURL = () => `blob:markdown/${++objectUrlSeq}`
  ;(globalThis as any).URL.revokeObjectURL = () => {}
})

describe("MarkdownMedia image", () => {
  test("loads the preview but hands the viewer the original", async () => {
    const { getByTestId } = render(
      createElement(MarkdownMedia, { src: imageSrcHref(WORKSPACE_PATH), alt: "shot" }),
    )

    const image = await waitFor(() => getByTestId("chat-media-image"))
    expect(fetchCalls).toEqual([`${ORIGINAL_URL}?w=640`])

    fireEvent.click(image)
    const viewer = await waitFor(() => getByTestId("image-viewer"))
    expect(viewer.getAttribute("data-url")).toBe(ORIGINAL_URL)
  })

  test("a failed load offers a tap to retry instead of the raw URL", async () => {
    respond = () => new Response("gone", { status: 404 })
    const { getByTestId, getByText, queryByTestId } = render(
      createElement(MarkdownMedia, { src: imageSrcHref(WORKSPACE_PATH), alt: "shot" }),
    )

    await waitFor(() => expect(getByText(/tap to retry/i)).toBeTruthy())
    expect(queryByTestId("chat-media-image")).toBeNull()
    expect(fetchCalls).toEqual([`${ORIGINAL_URL}?w=640`])

    respond = () => new Response(new Uint8Array([1, 2, 3]), { status: 200 })
    fireEvent.click(getByTestId("chat-media-unavailable"))

    await waitFor(() => expect(getByTestId("chat-media-image")).toBeTruthy())
    expect(fetchCalls).toHaveLength(2)
  })
})
