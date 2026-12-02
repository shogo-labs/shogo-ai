// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-630 — the desktop and the web app read a `file://` share from the machine
 * that minted it, not from this device's disk.
 *
 * The bug: `ShareFileViewer` opted the desktop out (`desktopPath = desktop ?
 * null : …`), so every `file://` link was fetched from the desktop's own
 * `/api/local-files`. A path shared by a workspace hosted on another machine —
 * a Windows desktop's `C:/Users/…` opened on a Mac, or `/Users/…` opened on
 * Windows — was always refused there: 403 "Path is outside the allowed
 * folders", or "File not found".
 *
 * Each case below is one of the causes, and each fails without the fix:
 *
 *   §1 the desktop's own-disk shortcut for a workspace it only relays
 *   §2 the web markdown chip / preview card never attaching a runtime
 *   §4 the cloud relay dropping `Range`, so a video could not seek
 *   §5 the raw route text (the API's own wording) shown in the viewer
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { resolve } from "node:path"
import React from "react"
import { createReactNativeMock } from "../../../test/react-native-mock"
import * as lucideStub from "../../../test/stubs/lucide-react-native"

const API = "http://localhost:8002"

mock.module("react-native", () =>
  createReactNativeMock({
    Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web },
    useWindowDimensions: () => ({ width: 1200, height: 800, scale: 1, fontScale: 1 }),
    Pressable: ({
      accessibilityLabel,
      children,
      onPress,
      disabled,
      testID,
    }: Record<string, unknown>) =>
      React.createElement(
        "button",
        {
          "aria-label": accessibilityLabel as string,
          "data-rn-shim": testID as string,
          disabled: !!disabled,
          onClick: disabled ? undefined : (onPress as () => void),
        },
        children as React.ReactNode,
      ),
  } as never),
)
mock.module("lucide-react-native", () => lucideStub)
mock.module(resolve(import.meta.dir, "../../ui/LiquidGlassBackdrop"), () => ({
  LiquidGlassBackdrop: () => null,
}))
mock.module("../FileTypeIcon", () => ({ FileTypeIcon: () => null }))
mock.module("../../chat/MarkdownText", () => ({
  MarkdownText: ({ children }: { children: string }) => <div>{children}</div>,
}))
mock.module("../../project/panels/ide/CodeEditor", () => ({
  CodeEditor: () => null,
}))
mock.module("../../project/panels/ide/FilePreview", () => ({
  FilePreview: () => null,
  previewLanguageFor: (name: string) => {
    const ext = name.split(".").pop()?.toLowerCase() ?? ""
    if (["png", "jpg", "jpeg", "gif", "webp", "svg"].includes(ext)) return "image"
    if (["mp4", "m4v", "webm", "mov"].includes(ext)) return "video"
    return null
  },
}))
mock.module("../../../contexts/theme", () => ({ useResolvedTheme: () => "dark" }))
mock.module(resolve(import.meta.dir, "../../../lib/api-url"), () => ({ API_URL: API }))

const { ShareFileView } = await import("../ShareFileViewer")
const { _resetSharedFileHostNamesForTests } = await import("../use-shared-file-host-name")
const { installAgentFetchMock, recordedAgentFetch } = await import(
  "../../../test/helpers/mockAgentFetch"
)
const { setCloudWorkspacesState } = await import("../../../lib/workspace-route")

const fetcher = recordedAgentFetch()
const originalCreate = URL.createObjectURL
const originalRevoke = URL.revokeObjectURL

/** A workspace this desktop relays to the cloud (`isCloudWorkspace`). */
function relayedWorkspace(id: string) {
  setCloudWorkspacesState({
    signedIn: true,
    cloudUrl: "https://studio.shogo.ai",
    reachable: true,
    user: null,
    workspaces: [{ id, name: "Team", slug: "team", kind: "team" }],
  })
}

function installDesktop() {
  const bridge = {
    isDesktop: true,
    platform: "darwin",
    revealPath: mock(async () => ({ ok: true })),
    openPath: mock(async () => ({ ok: true })),
  }
  ;(globalThis as any).window.shogoDesktop = bridge
  return bridge
}

function localTarget(path: string, workspaceId: string) {
  return {
    kind: "local" as const,
    href: `/api/local-files?path=${encodeURIComponent(path)}`,
    name: path.split("/").pop() ?? "file",
    path,
    workspaceId,
  }
}

beforeEach(() => {
  fetcher.calls.length = 0
  fetcher.setCatchAll(
    () => new Response("bytes", { status: 206, headers: { "content-type": "image/png", "content-range": "bytes 0-0/2048" } }),
  )
  installAgentFetchMock(fetcher.handler)
  _resetSharedFileHostNamesForTests()
  URL.createObjectURL = mock(() => "blob:shared") as unknown as typeof URL.createObjectURL
  URL.revokeObjectURL = mock(() => {}) as unknown as typeof URL.revokeObjectURL
})

afterEach(() => {
  delete (globalThis as any).window.shogoDesktop
  setCloudWorkspacesState({
    signedIn: false,
    cloudUrl: null,
    reachable: true,
    user: null,
    workspaces: [],
  })
  installAgentFetchMock(async () => new Response("{}"))
  URL.createObjectURL = originalCreate
  URL.revokeObjectURL = originalRevoke
})

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react")

afterEach(() => cleanup())

describe("a file shared from a workspace hosted on another machine (SHO-630)", () => {
  test("a Mac desktop reads a Windows host's C:/… file through the cloud relay", async () => {
    installDesktop()
    relayedWorkspace("ws-win")
    const path = "C:/Users/russell/Pictures/clip 1.mp4"

    render(<ShareFileView target={localTarget(path, "ws-win")} />)

    await waitFor(() => expect(fetcher.calls.length).toBeGreaterThan(0))
    // `/api/cloud/<ws>` is how this desktop reaches the cloud, and the doubled
    // slash is what keeps a POSIX path absolute — a drive path keeps its own
    // anchor instead.
    expect(fetcher.calls[0]!.url).toBe(
      `${API}/api/cloud/ws-win/workspaces/ws-win/agent-proxy/agent/workspace/download/C%3A/Users/russell/Pictures/clip%201.mp4`,
    )
    expect(new Headers(fetcher.calls[0]!.init?.headers).get("Range")).toBe("bytes=0-0")
  })

  test("a Windows desktop reads a Mac host's /Users/… file, spaces and all", async () => {
    installDesktop()
    relayedWorkspace("ws-mac")
    const path = "/Users/russell/Library/Application Support/Shogo/out/photo.png"

    const { container } = render(<ShareFileView target={localTarget(path, "ws-mac")} />)

    await waitFor(() => expect(fetcher.calls.length).toBeGreaterThan(0))
    expect(fetcher.calls[0]!.url).toBe(
      `${API}/api/cloud/ws-mac/workspaces/ws-mac/agent-proxy/agent/workspace/download//Users/russell/Library/Application%20Support/Shogo/out/photo.png`,
    )
    await waitFor(() =>
      expect(container.querySelector('[data-testid="share-file-content"]')).toBeTruthy(),
    )
    // The file is not on this computer, so there is nothing here to reveal.
    expect(container.querySelector('[data-rn-shim="share-file-reveal"]')).toBeNull()
  })

  test("a workspace this desktop hosts keeps using /api/local-files, and Reveal", async () => {
    installDesktop()
    const path = "/Users/russell/Shogo/workspaces/proj/out/photo.png"

    const { container } = render(<ShareFileView target={localTarget(path, "local-ws-1")} />)

    await waitFor(() => expect(fetcher.calls.length).toBeGreaterThan(0))
    expect(fetcher.calls[0]!.url).toBe(`${API}/api/local-files?path=${encodeURIComponent(path)}`)
    await waitFor(() =>
      expect(container.querySelector('[data-rn-shim="share-file-reveal"]')).toBeTruthy(),
    )
  })

  test("a refused path shows the app's own copy, never the route's raw text", async () => {
    installDesktop()
    // A renderable type on purpose: a file the viewer cannot render at all
    // takes the local fast path (SHO-626), so it never asks the workspace and
    // has no refusal to show.
    const path = "/Users/russell/Desktop/loose/photo.png"
    fetcher.setCatchAll(
      () =>
        new Response(
          JSON.stringify({
            error: { code: "invalid_path", message: "This is not a file path on this computer" },
          }),
          {
            status: 400,
            headers: { "content-type": "application/json" },
          },
        ),
    )

    const { container } = render(<ShareFileView target={localTarget(path, "local-ws-1")} />)

    const error = await waitFor(() => {
      const node = container.querySelector('[data-rn-shim="share-file-error"]')
      expect(node).toBeTruthy()
      return node!
    })
    expect(error.textContent).toBe("This link isn't a file path on this computer")
    expect(error.textContent).not.toContain("This is not a file path on this computer")
    expect(container.querySelector('[data-rn-shim="share-file-reveal"]')).toBeTruthy()
  })

  test("a refused remote path names the computer that holds it", async () => {
    installDesktop()
    relayedWorkspace("ws-win")
    const path = "C:/Users/russell/Pictures/clip 1.mp4"
    fetcher.setRoute("/api/machines", () =>
      new Response(
        JSON.stringify({
          machines: [{ id: "m-1", name: "Rusty-PC", workspaces: [{ id: "ws-win", name: "Team" }] }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      ),
    )
    // What the runtime answers for an absolute path outside the folder it may
    // serve — a folder-linked project's own directory, say.
    fetcher.setCatchAll(
      () => new Response(JSON.stringify({ error: { message: "Path outside workspace" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      }),
    )

    const { container } = render(<ShareFileView target={localTarget(path, "ws-win")} />)

    const error = await waitFor(() => {
      const node = container.querySelector('[data-rn-shim="share-file-error"]')
      expect(node).toBeTruthy()
      return node!
    })
    expect(error.textContent).toBe("This file is on Rusty-PC, outside its workspace. Open it there")
  })

  test("Reveal opens the real path, never the rewritten one", async () => {
    const bridge = installDesktop()
    const path = "/Users/russell/Shogo/workspaces/proj/out/photo.png"

    const { container } = render(<ShareFileView target={localTarget(path, "local-ws-1")} />)
    await waitFor(() =>
      expect(container.querySelector('[data-rn-shim="share-file-reveal"]')).toBeTruthy(),
    )
    fireEvent.click(container.querySelector('[data-rn-shim="share-file-reveal"]')!)

    await waitFor(() => expect(bridge.revealPath).toHaveBeenCalled())
    expect((bridge.revealPath as any).mock.calls[0][0]).toBe(path)
  })
})
