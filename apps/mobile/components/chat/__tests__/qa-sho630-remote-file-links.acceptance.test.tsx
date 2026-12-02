// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-630 acceptance — a `file://` share renders and opens from the machine
 * that minted it, on the surfaces that are not the viewer.
 *
 * `ShareFileViewer.desktop-remote.test.tsx` covers the side pane. The card's
 * AC7 also names the two surfaces that decide *before* a tap: the inline
 * preview card and the markdown chip that web, desktop and team chat all
 * render through `MarkdownText.web`. Both used to hand the URL to
 * `resolveChatAttachmentUrl`, i.e. this device's own `/api/local-files`, so a
 * remote workspace's picture was a broken card on every platform.
 */
import { afterEach, describe, expect, mock, test } from "bun:test"
import { cleanup, fireEvent, render } from "@testing-library/react"
import React from "react"
import { createReactNativeMock } from "../../../test/react-native-mock"

const API = "https://api.test"

mock.module("react-native", () =>
  createReactNativeMock({
    useWindowDimensions: () => ({ width: 900, height: 700, scale: 1, fontScale: 1 }),
  }),
)
mock.module("@shogo/shared-ui/primitives", () => ({
  cn: (...args: unknown[]) => args.filter(Boolean).join(" "),
}))
mock.module("../../../lib/agent-image-source", () => ({
  useAgentImageSource: (uri: string | null) => (uri ? { uri } : null),
  getAgentImageSource: (uri: string) => ({ uri }),
  // The viewer's media path reads these too (SHO-620); a partial mock makes
  // Bun refuse the module outright, so every export its importers use is here.
  agentThumbnailUrl: (uri: string | null) => uri,
  useAgentImage: (uri: string | null) => ({
    source: uri ? { uri } : null,
    failed: false,
    retry: () => {},
    onImageError: () => false,
  }),
}))
mock.module("../../../lib/api-url", () => ({ API_URL: API }))

const { ChatMarkdown } = await import("../ChatMarkdown")
const { ChatContextProvider } = await import("../ChatContext")
const { ShareFileProvider } = await import("../share-file-context")
const { setActiveWorkspaceId, clearActiveWorkspaceId } = await import("../../../lib/workspace-store")

afterEach(() => {
  cleanup()
  clearActiveWorkspaceId()
})

const MAC_PATH = "/Users/me/Library/Application Support/Shogo/out/shot.png"
/** What `share_file` mints: `pathToFileURL` percent-encodes the space. */
const MAC_HREF = "file:///Users/me/Library/Application%20Support/Shogo/out/shot.png"
const WIN_PATH = "C:/Users/russell/Pictures/shot.png"

function renderMd(text: string, chat: { agentUrl?: string; workspaceId?: string } | null, open?: (t: any) => void) {
  const tree = (
    <ShareFileProvider open={open ?? (() => {})}>
      <ChatMarkdown isStreaming={false}>{text}</ChatMarkdown>
    </ShareFileProvider>
  )
  const wrapped = chat ? <ChatContextProvider value={{ agentUrl: chat.agentUrl, workspaceId: chat.workspaceId } as any}>{tree}</ChatContextProvider> : tree
  return render(wrapped).container
}

describe("SHO-630 — a remote file:// share on the surfaces that render it", () => {
  test("the inline preview of a remote picture loads from the chat's runtime", () => {
    const container = renderMd(`Here: [shot.png](${MAC_HREF})`, {
      agentUrl: "https://agent.test",
      workspaceId: "ws-1",
    })

    const img = container.querySelector('[data-rn-shim="chat-file-preview-image"] img') as HTMLImageElement
    expect(img).toBeTruthy()
    expect(img.getAttribute("src")).toBe(
      `https://agent.test/agent/workspace/download//Users/me/Library/Application%20Support/Shogo/out/shot.png`,
    )
  })

  test("a Windows host's drive path is one anchor, not a doubled separator", () => {
    const container = renderMd(`[shot.png](file:///${WIN_PATH})`, {
      agentUrl: "https://agent.test",
      workspaceId: "ws-1",
    })

    const img = container.querySelector('[data-rn-shim="chat-file-preview-image"] img') as HTMLImageElement
    expect(img.getAttribute("src")).toBe(
      "https://agent.test/agent/workspace/download/C%3A/Users/russell/Pictures/shot.png",
    )
  })

  test("without a chat runtime it falls back to the active workspace's proxy (team chat)", () => {
    setActiveWorkspaceId("ws-team")
    const container = renderMd(`[shot.png](${MAC_HREF})`, null)

    const img = container.querySelector('[data-rn-shim="chat-file-preview-image"] img') as HTMLImageElement
    expect(img.getAttribute("src")).toBe(
      `${API}/api/workspaces/ws-team/agent-proxy/agent/workspace/download//Users/me/Library/Application%20Support/Shogo/out/shot.png`,
    )
  })

  test("the chip hands the viewer the runtime and workspace the file belongs to", () => {
    const opened: Array<Record<string, unknown>> = []
    const container = renderMd(
      `[shot.png](${MAC_HREF})`,
      { agentUrl: "https://agent.test", workspaceId: "ws-1" },
      (target) => opened.push(target as Record<string, unknown>),
    )

    fireEvent.click(container.querySelector('[data-testid="chat-file-chip"]') as HTMLElement)

    expect(opened).toHaveLength(1)
    expect(opened[0]).toMatchObject({ kind: "local", agentUrl: "https://agent.test", workspaceId: "ws-1" })
    expect(opened[0]!.path).toBe(MAC_PATH)
  })
})
