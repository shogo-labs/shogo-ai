// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-625 — a file shared from a **remote workspace** opens on a phone.
 *
 * Two causes, both fixed here:
 *
 *   §1 the viewer's reads went through a plain `fetch`, which on native sends no
 *      session at all, so a file behind `/agent/workspace/download/…` answered
 *      401 before any media element mounted. They now go through `agentFetch`
 *      (web: the browser's cookie, native: a `Cookie` header + `credentials:
 *      "omit"`), and a native `<Image>` carries the same header for the app's
 *      own origin — never for a third-party host.
 *   §2 a desktop `share_file` `file://` link was resolved against the cloud API,
 *      which serves no `/api/local-files` route: a 404 for a file sitting on a
 *      paired desktop's disk. It is now fetched from the chat's runtime (the
 *      agent proxy), whose tunnel forwards it to the desktop that can read it.
 */
import { afterEach, describe, expect, mock, test } from "bun:test"
import { resolve } from "node:path"
import React from "react"
import { createReactNativeMock } from "../../../test/react-native-mock"
import * as lucideStub from "../../../test/stubs/lucide-react-native"

const COOKIE = "better-auth.session_token=native-cookie"
const API = "https://api.test"

const imageSources: Array<{ uri?: string; headers?: Record<string, string> }> = []

mock.module("react-native", () =>
  createReactNativeMock({
    Platform: { OS: "ios", select: (options: Record<string, unknown>) => options.ios ?? options.default },
    // A phone's Image: the test needs the URL *and* the headers it was handed.
    Image: ({ source, accessibilityLabel }: { source?: { uri?: string; headers?: Record<string, string> }; accessibilityLabel?: string }) => {
      imageSources.push(source ?? {})
      return <img data-testid="rn-image" data-uri={source?.uri} alt={accessibilityLabel} />
    },
    // The passthrough shim drops `onPress`; the viewer's download control needs
    // a real DOM click to be exercised.
    Pressable: ({
      accessibilityLabel,
      children,
      onPress,
      disabled,
      testID,
    }: Record<string, unknown>) => (
      <button
        aria-label={accessibilityLabel as string}
        data-rn-shim={testID as string}
        disabled={!!disabled}
        onClick={disabled ? undefined : (onPress as () => void)}
      >
        {children as React.ReactNode}
      </button>
    ),
  } as never),
)
mock.module("lucide-react-native", () => lucideStub)
// The viewer's close control is the shared glass button, whose backdrop samples
// the screen through expo-blur: a null backdrop keeps the chrome without it.
mock.module(resolve(import.meta.dir, "../../ui/LiquidGlassBackdrop"), () => ({
  LiquidGlassBackdrop: () => null,
}))
mock.module("../FileTypeIcon", () => ({ FileTypeIcon: () => null }))
mock.module("../../../contexts/theme", () => ({ useResolvedTheme: () => "dark" }))
mock.module("../../chat/MarkdownText", () => ({
  MarkdownText: ({ children }: { children: string }) => <div data-testid="markdown-body">{children}</div>,
}))
mock.module("../../project/panels/ide/FilePreview", () => ({
  FilePreview: ({ kind }: { kind: string }) => <div data-testid="file-preview" data-kind={kind} />,
  previewLanguageFor: (name: string) => {
    const ext = name.split(".").pop()?.toLowerCase() ?? ""
    if (["png", "jpg", "jpeg", "gif", "webp", "bmp", "avif", "svg", "ico"].includes(ext)) return "image"
    if (["mp4", "m4v", "webm", "mov"].includes(ext)) return "video"
    return null
  },
}))
mock.module("../../project/panels/ide/CodeEditor", () => ({
  CodeEditor: ({ value }: { value: string }) => <div data-testid="code-editor">{value}</div>,
}))
mock.module("react-native-webview", () => ({
  default: ({ source, testID }: { source: { uri: string }; testID?: string }) => (
    <div data-testid={testID ?? "file-view-pdf"} data-uri={source.uri} />
  ),
}))
mock.module("../../../lib/api-url", () => ({ API_URL: API }))
// The host-named error line reads the paired machines through the domain
// collection. No workspace is in view in this harness, so the name stays null
// and the generic sentence is what a person sees — and mocking it keeps the
// shared-app React copy out of a mobile component test (SHO-630).
mock.module("../../../contexts/domain", () => ({
  useWorkspaceCollectionOptional: () => null,
}))
mock.module(resolve(import.meta.dir, "../../../lib/auth-client"), () => ({
  authClient: { getCookie: () => COOKIE },
  nativeSessionCookie: () => COOKIE,
}))
// The real module is `createAgentImageSource(core)` + this platform + the stored
// cookie, so the test builds it the same way and does not depend on module
// mocks another file in the run may have left behind.
mock.module(resolve(import.meta.dir, "../../../lib/agent-image-source"), () => ({
  getAgentImageSource: (uri: string) => ({
    uri,
    headers: { Cookie: COOKIE },
  }),
  useAgentImageSource: (uri: string | null) => (uri ? { uri, headers: { Cookie: COOKIE } } : null),
}))
const downloads: Array<{ url: string; name: string; headers?: Record<string, string> }> = []
mock.module(resolve(import.meta.dir, "../../../lib/attachment-download"), () => ({
  downloadAttachment: mock(async (url: string, name: string, options?: { headers?: Record<string, string> }) => {
    downloads.push({ url, name, headers: options?.headers })
  }),
}))

// The preload replaces `agent-fetch` with a handler that attaches nothing. This
// suite needs the real init builders, so it installs its own `agentFetch` that
// records what the app would have sent.
const { authedFetchInit, authedCredentials } = await import("../../../lib/authed-fetch-init")
const agentFetchCalls: Array<{ url: string; init?: RequestInit }> = []
mock.module(resolve(import.meta.dir, "../../../lib/agent-fetch"), () => ({
  agentFetch: async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
    const merged = authedFetchInit(init)
    agentFetchCalls.push({ url, init: merged })
    return fetch(url, merged)
  },
  nativeAuthHeaders: () => ({ Cookie: COOKIE }),
  authedCredentials,
  authedFetchInit,
}))

const { cleanup, fireEvent, render, waitFor } = await import("@testing-library/react")
const { ShareFileView } = await import("../ShareFileViewer")

const originalFetch = globalThis.fetch

afterEach(() => {
  cleanup()
  globalThis.fetch = originalFetch
  agentFetchCalls.length = 0
  imageSources.length = 0
  downloads.length = 0
})

function probeResponse(init: ResponseInit = {
  status: 206,
  headers: { "content-type": "image/png", "content-range": "bytes 0-0/2048" },
}): void {
  globalThis.fetch = mock(async () => new Response("bytes", init)) as unknown as typeof fetch
}

function headers(init?: RequestInit): Record<string, string> {
  return (init?.headers as Record<string, string> | undefined) ?? {}
}

describe("a remote workspace's file on a phone (SHO-625)", () => {
  test("the range probe carries the session and omits the cookie jar", async () => {
    probeResponse()

    render(<ShareFileView target={{ kind: "share", href: "/api/f/tok", name: "clip.mp4" }} />)

    await waitFor(() => expect(agentFetchCalls.length).toBeGreaterThan(0))
    const probe = agentFetchCalls[0]!
    expect(probe.url).toBe(`${API}/api/f/tok`)
    expect(headers(probe.init).Range).toBe("bytes=0-0")
    expect(headers(probe.init).Cookie).toBe(COOKIE)
    expect(probe.init?.credentials).toBe("omit")
  })

  test("the full fetch for a text file carries the session too", async () => {
    globalThis.fetch = mock(async () =>
      new Response("hello", { status: 200, headers: { "content-type": "text/plain" } }),
    ) as unknown as typeof fetch

    render(<ShareFileView target={{ kind: "stored", href: "/api/chat-attachments/k/notes.txt", name: "notes.txt" }} />)

    await waitFor(() => expect(agentFetchCalls.length).toBeGreaterThan(0))
    const read = agentFetchCalls[0]!
    expect(read.url).toBe(`${API}/api/chat-attachments/k/notes.txt`)
    expect(headers(read.init).Cookie).toBe(COOKIE)
    expect(headers(read.init).Range).toBeUndefined()
    expect(read.init?.credentials).toBe("omit")
  })

  test("a picture renders through a source that carries the session", async () => {
    probeResponse()

    const { container } = render(
      <ShareFileView target={{ kind: "share", href: "/api/f/tok", name: "photo.png" }} />,
    )

    await waitFor(() => expect(container.querySelector('[data-testid="rn-image"]')).toBeTruthy())
    expect(imageSources.at(-1)?.uri).toBe(`${API}/api/f/tok`)
    expect(imageSources.at(-1)?.headers).toEqual({ Cookie: COOKIE })
  })

  test("a third-party picture gets no session, and is fetched without one", async () => {
    probeResponse()

    const { container } = render(
      <ShareFileView target={{ kind: "share", href: "https://cdn.example/photo.png", name: "photo.png" }} />,
    )

    await waitFor(() => expect(container.querySelector('[data-testid="rn-image"]')).toBeTruthy())
    expect(imageSources.at(-1)?.uri).toBe("https://cdn.example/photo.png")
    expect(imageSources.at(-1)?.headers).toBeUndefined()
    expect(agentFetchCalls).toHaveLength(0)
  })

  test("a desktop file:// link is fetched through the runtime's workspace download", async () => {
    probeResponse()
    const agentUrl = `${API}/api/workspaces/ws-1/agent-proxy`
    const path = "/Users/me/Library/Application Support/Shogo/out/photo.png"

    const { container } = render(
      <ShareFileView
        target={{
          kind: "local",
          href: `/api/local-files?path=${encodeURIComponent(path)}`,
          name: "photo.png",
          path,
          agentUrl,
        }}
      />,
    )

    // `/agent/workspace/download//<absolute path>` — the doubled separator keeps
    // the path absolute when the runtime strips the route prefix, and the cloud
    // range-windows it through the tunnel. A workspace-scoped proxy does not
    // forward `/api/local-files` to the desktop's local API, which is why the
    // viewer asks for this route instead (SHO-625).
    const expected =
      `${agentUrl}/agent/workspace/download/` +
      "/Users/me/Library/Application%20Support/Shogo/out/photo.png"
    await waitFor(() => expect(container.querySelector('[data-testid="rn-image"]')).toBeTruthy())
    expect(agentFetchCalls[0]!.url).toBe(expected)
    expect(headers(agentFetchCalls[0]!.init).Cookie).toBe(COOKIE)
    expect(container.querySelector('[data-testid="rn-image"]')?.getAttribute("data-uri")).toBe(expected)
  })

  test("a path outside the workspace root says the file is not shared", async () => {
    probeResponse({ status: 400, headers: { "content-type": "application/json" } })
    const path = "/Users/me/code/linked-repo/photo.png"

    const { container } = render(
      <ShareFileView
        target={{
          kind: "local",
          href: `/api/local-files?path=${encodeURIComponent(path)}`,
          name: "photo.png",
          path,
          agentUrl: `${API}/api/workspaces/ws-1/agent-proxy`,
        }}
      />,
    )

    const error = await waitFor(() => {
      const node = container.querySelector('[data-rn-shim="share-file-error"]')
      expect(node).toBeTruthy()
      return node!
    })
    expect(error.textContent).toContain("desktop that hosts this workspace")
  })

  test("a loopback share token is asked of our own API, host dropped", async () => {
    probeResponse()

    const { container } = render(
      <ShareFileView target={{ kind: "share", href: "http://localhost:39100/api/f/tok", name: "photo.png" }} />,
    )

    await waitFor(() => expect(container.querySelector('[data-testid="rn-image"]')).toBeTruthy())
    expect(agentFetchCalls[0]!.url).toBe(`${API}/api/f/tok`)
    expect(container.querySelector('[data-testid="rn-image"]')?.getAttribute("data-uri")).toBe(`${API}/api/f/tok`)
  })

  test("with no runtime to reach it, a desktop link says where the file is", async () => {
    const path = "/Users/me/Library/Application Support/Shogo/out/report.pdf"
    globalThis.fetch = mock(async () => new Response("{}", { status: 404 })) as unknown as typeof fetch

    const { container } = render(
      <ShareFileView
        target={{ kind: "local", href: `/api/local-files?path=${encodeURIComponent(path)}`, name: "report.pdf", path }}
      />,
    )

    const error = await waitFor(() => {
      const node = container.querySelector('[data-rn-shim="share-file-error"]') ?? container.querySelector('[data-testid="share-file-error"]')
      expect(node).toBeTruthy()
      return node!
    })
    expect(error.textContent).toContain("desktop that hosts this workspace")
    // No file was asked for — the only read here is the machines lookup behind
    // the machine name in the error text.
    expect(
      agentFetchCalls.filter((call) => call.url.includes("/agent/workspace/download/")),
    ).toHaveLength(0)
  })

  test("an offline desktop says to retry, not 502", async () => {
    probeResponse({ status: 503, headers: { "content-type": "application/json" } })
    const path = "/Users/me/out/report.pdf"
    const agentUrl = `${API}/api/workspaces/ws-1/agent-proxy`

    const { container } = render(
      <ShareFileView
        target={{
          kind: "local",
          href: `/api/local-files?path=${encodeURIComponent(path)}`,
          name: "report.pdf",
          path,
          agentUrl,
        }}
      />,
    )

    const error = await waitFor(() => {
      const node = container.querySelector('[data-rn-shim="share-file-error"]') ?? container.querySelector('[data-testid="share-file-error"]')
      expect(node).toBeTruthy()
      return node!
    })
    expect(error.textContent).toContain("Runtime unavailable")
  })

  test("a download asks for the file with the same session", async () => {
    probeResponse()

    const { container } = render(
      <ShareFileView target={{ kind: "share", href: "http://localhost:39100/api/f/tok", name: "photo.png" }} />,
    )

    await waitFor(() => expect(container.querySelector('[data-rn-shim="share-file-download"]')).toBeTruthy())
    fireEvent.click(container.querySelector('[data-rn-shim="share-file-download"]')!)

    await waitFor(() => expect(downloads).toHaveLength(1))
    expect(downloads[0]!.url).toBe(`${API}/api/f/tok`)
    expect(downloads[0]!.headers).toEqual({ Cookie: COOKIE })
  })
})
