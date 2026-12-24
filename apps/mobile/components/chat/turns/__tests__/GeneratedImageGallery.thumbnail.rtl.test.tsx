// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A generated-image tile paints a 640 px preview and offers a retry when the
 * load fails (SHO-620).
 *
 * Before this, every tile in a `generate_image` gallery downloaded the original
 * output — a multi-MB PNG each — and a single failed load stayed failed for
 * good, because the hook fell back to the raw workspace URL (no session, so it
 * failed again) and nothing asked a second time.
 */

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test"
import { fireEvent, render, waitFor } from "@testing-library/react"
import { createElement } from "react"

const AGENT_URL = "https://api.example.com/api/projects/p1/agent-proxy"
const IMAGE_PATH = "files/generated/a.png"
const ORIGINAL_URL = `${AGENT_URL}/agent/workspace/download/${IMAGE_PATH}`
const PREVIEW_URL = `${ORIGINAL_URL}?w=640`

const fetchCalls: string[] = []
let respond: (uri: string) => Response | Promise<Response> = () => okResponse()

function okResponse(): Response {
  return new Response(new Uint8Array([1, 2, 3]), { status: 200 })
}

mock.module("../../../../lib/agent-fetch", () => ({
  agentFetch: async (uri: string) => {
    fetchCalls.push(uri)
    return respond(uri)
  },
}))
mock.module("../../../../lib/auth-client", () => ({
  authClient: { getCookie: () => null },
  nativeSessionCookie: () => null,
}))
mock.module("@shogo/shared-ui/primitives", () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(" "),
}))
// The viewer and its context menu pull in gestures and modal chrome; this spec
// is about what the tile loads and what a tap does.
mock.module("../../ImagePreviewModal", () => ({
  ImagePreviewModal: () => null,
  ChatImageContextMenu: () => null,
}))
mock.module("../../generated-image-actions", () => ({
  runGeneratedImageAction: async () => undefined,
}))

const { configureNearViewport, resetNearViewport } = await import("../../../../lib/near-viewport")
const { resetAgentImageCache } = await import("../../../../lib/agent-image-source")
const { GalleryTile } = await import("../GeneratedImageGallery")

// happy-dom ships an IntersectionObserver that never reports, so the gate's
// safety timer is what makes the tile visible here.
configureNearViewport({ fallbackMs: 0 })
afterAll(() => resetNearViewport())

let objectUrlSeq = 0
beforeEach(() => {
  resetAgentImageCache()
  fetchCalls.length = 0
  respond = () => okResponse()
  objectUrlSeq = 0
  ;(globalThis as any).URL.createObjectURL = () => `blob:tile/${++objectUrlSeq}`
  ;(globalThis as any).URL.revokeObjectURL = () => {}
})

/** The RN shim marks a host element with `data-rn-shim`, not `data-testid`. */
const card = (container: HTMLElement) =>
  container.querySelector('[data-rn-shim="generated-image-card"]')!

const tile = (onPress: () => void = () => {}) =>
  createElement(GalleryTile, {
    id: "tool-1",
    result: { path: IMAGE_PATH, size: "1024x1024" },
    agentUrl: AGENT_URL,
    width: 200,
    onPress,
  })

describe("GalleryTile", () => {
  test("asks the runtime for the 640 px preview, never the original", async () => {
    const { container } = render(tile())

    await waitFor(() => expect(fetchCalls).toEqual([PREVIEW_URL]))
    expect(card(container)).toBeTruthy()
  })

  test("a tap on a healthy tile opens the viewer", async () => {
    const pressed: string[] = []
    const { container } = render(tile(() => pressed.push("open")))

    await waitFor(() => expect(fetchCalls).toHaveLength(1))
    fireEvent.click(card(container))
    expect(pressed).toEqual(["open"])
  })

  test("a failed load shows Tap to retry and asks again", async () => {
    respond = () => new Response("gone", { status: 404 })
    const pressed: string[] = []
    const { container, getByText } = render(tile(() => pressed.push("open")))

    await waitFor(() => expect(getByText("Tap to retry")).toBeTruthy())
    expect(pressed).toEqual([])

    respond = () => okResponse()
    fireEvent.click(card(container))

    await waitFor(() => expect(fetchCalls).toHaveLength(2))
    expect(fetchCalls[1]).toBe(PREVIEW_URL)
    // The tap retried; it did not open the viewer on a broken image.
    expect(pressed).toEqual([])
  })
})
