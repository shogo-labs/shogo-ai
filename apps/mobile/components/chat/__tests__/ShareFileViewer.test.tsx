// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A dead link says what went wrong in the viewer: the API's `code`, in words.
 * It never shows the user raw JSON, and it never navigates anywhere (SHO-80).
 *
 * A live one is shown, not described: the shared file body decides the
 * renderer from the name, so an `.mp4` is a playing `<video>` even when the
 * response says `application/octet-stream` (SHO-165).
 */

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { resolve } from "node:path"
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react"
import React from "react"
import { createReactNativeMock } from "../../../test/react-native-mock"
import * as lucideStub from "../../../test/stubs/lucide-react-native"

const { createElement } = React

mock.module("react-native", () =>
  createReactNativeMock({
    Platform: { OS: "web", select: (options: Record<string, unknown>) => options.web },
    useWindowDimensions: () => ({ width: 900, height: 700, scale: 1, fontScale: 1 }),
    // The viewer's header actions are Pressables; the passthrough mock drops
    // `onPress`, so wire it to a real DOM click to exercise Show in Finder.
    Pressable: ({
      accessibilityLabel,
      children,
      onPress,
      disabled,
      testID,
    }: Record<string, unknown>) =>
      createElement(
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
// The viewer's close control is the shared glass button. Its backdrop samples
// the screen (expo-blur / expo-glass-effect), which this DOM suite is not
// about: a null backdrop keeps the glass chrome in the tree without it.
mock.module(resolve(import.meta.dir, "../../ui/LiquidGlassBackdrop"), () => ({
  LiquidGlassBackdrop: () => null,
}))
const Icon = () => null
mock.module("../FileTypeIcon", () => ({ FileTypeIcon: Icon }))
mock.module("../../../contexts/theme", () => ({ useResolvedTheme: () => "dark" }))
mock.module("../../chat/MarkdownText", () => ({
  MarkdownText: ({ children }: { children: string }) => <div data-testid="markdown-body">{children}</div>,
}))
mock.module("../../project/panels/ide/CodeEditor", () => ({
  CodeEditor: ({ value, readOnly }: { value: string; readOnly?: boolean }) => (
    <div data-testid="code-editor" data-readonly={String(!!readOnly)}>
      {value}
    </div>
  ),
}))

const { ShareFileView } = await import("../ShareFileViewer")

// Every read of an app-owned URL now goes through `agentFetch` so the session
// rides along on native (SHO-625); this suite drives the byte handling, so the
// authed fetch delegates to whatever the test stubbed on `globalThis.fetch`.
const { installAgentFetchMock, restoreAgentFetch } = await import("../../../test/helpers/mockAgentFetch")

const target = { kind: "share" as const, href: "/api/f/signed-token", name: "q4-report.pdf" }
const originalFetch = globalThis.fetch
const originalCreate = URL.createObjectURL
const originalRevoke = URL.revokeObjectURL

function installDesktopBridge(overrides: Record<string, unknown> = {}) {
  const bridge = {
    isDesktop: true,
    platform: "darwin",
    revealPath: mock(async () => ({ ok: true })),
    openPath: mock(async () => ({ ok: true })),
    ...overrides,
  }
  ;(globalThis as any).window.shogoDesktop = bridge
  return bridge
}

beforeEach(() => {
  installAgentFetchMock((input, init) => globalThis.fetch(input as RequestInfo, init))
})

afterEach(() => {
  cleanup()
  delete (globalThis as any).window.shogoDesktop
  globalThis.fetch = originalFetch
  URL.createObjectURL = originalCreate
  URL.revokeObjectURL = originalRevoke
  restoreAgentFetch()
})

function respondWith(body: unknown, init: ResponseInit) {
  globalThis.fetch = mock(async () =>
    new Response(typeof body === "string" ? body : JSON.stringify(body), init),
  ) as unknown as typeof fetch
}

function stubBlobUrl() {
  const created: Blob[] = []
  URL.createObjectURL = mock((blob: Blob) => {
    created.push(blob)
    return "blob:shared-1"
  }) as unknown as typeof URL.createObjectURL
  URL.revokeObjectURL = mock(() => {}) as unknown as typeof URL.revokeObjectURL
  return created
}

describe("a file the API refuses", () => {
  test("shows the API code in words, not its JSON", async () => {
    respondWith({ error: { code: "expired", message: "This download link has expired" } }, {
      status: 404,
      headers: { "content-type": "application/json" },
    })

    render(<ShareFileView target={target} onClose={() => {}} />)

    const error = await waitFor(() => {
      const node = document.querySelector('[data-rn-shim="share-file-error"]')
      expect(node).toBeTruthy()
      return node!
    })
    expect(error.textContent).toBe("Link expired — ask for a new one")
    expect(error.textContent).not.toContain("{")
    expect(document.body.textContent).toContain("expired")
    expect(document.querySelector('[data-rn-shim="share-file-download"]')).toBeNull()
  })

  test("says so when the file is gone, and offers a retry", async () => {
    respondWith({ error: { code: "file_not_found", message: "File not found" } }, { status: 404 })

    render(<ShareFileView target={target} />)

    const error = await waitFor(() => {
      const node = document.querySelector('[data-rn-shim="share-file-error"]')
      expect(node).toBeTruthy()
      return node!
    })
    expect(error.textContent).toBe("File not found")
    expect(document.querySelector('[data-rn-shim="share-file-retry"]')).toBeTruthy()
  })
})

describe("a file the API serves", () => {
  test("renders the text and offers a download", async () => {
    respondWith("hello from the workspace", {
      status: 200,
      headers: { "content-type": "text/plain" },
    })

    render(<ShareFileView target={{ ...target, name: "notes.txt", href: "/api/f/abc" }} />)

    await waitFor(() => expect(document.body.textContent).toContain("hello from the workspace"))
    expect(document.querySelector('[data-rn-shim="share-file-download"]')).toBeTruthy()
  })

  test("streams a video from its link instead of buffering it to a blob", async () => {
    const blobs = stubBlobUrl()
    const requests: Array<{ url: string; range: string | null }> = []
    globalThis.fetch = mock(async (input: any, init?: RequestInit) => {
      requests.push({
        url: String(input),
        range: new Headers((init?.headers as Record<string, string>) ?? {}).get("range"),
      })
      return new Response(null, {
        status: 206,
        headers: { "content-type": "video/mp4", "content-range": "bytes 0-0/1572864" },
      })
    }) as unknown as typeof fetch

    const { container } = render(
      <ShareFileView target={{ ...target, name: "clip.mp4", href: "/api/f/mp4" }} />,
    )

    const video = await waitFor(() => {
      const node = container.querySelector("video")
      expect(node).toBeTruthy()
      return node!
    })
    // The element fetches the link itself, so it starts on the first range and
    // seeks with one — nothing was downloaded up front.
    expect(video.getAttribute("src")).toEndWith("/api/f/mp4")
    expect(blobs.length).toBe(0)
    // One one-byte probe, only to keep the error/size UX.
    expect(requests.length).toBe(1)
    expect(requests[0]!.range).toBe("bytes=0-0")
    expect(document.body.textContent).toContain("1.5 MB")
  })

  test("streams audio in an <audio controls> from its link", async () => {
    stubBlobUrl()
    globalThis.fetch = mock(
      async () =>
        new Response(null, {
          status: 206,
          headers: { "content-type": "audio/mpeg", "content-range": "bytes 0-0/4096" },
        }),
    ) as unknown as typeof fetch

    const { container } = render(
      <ShareFileView target={{ ...target, name: "voice.mp3", href: "/api/f/mp3" }} />,
    )

    const audio = await waitFor(() => {
      const node = container.querySelector("audio")
      expect(node).toBeTruthy()
      return node!
    })
    expect(audio.getAttribute("src")).toEndWith("/api/f/mp3")
  })

  test("a dead video link still shows the API's code, not a broken player", async () => {
    globalThis.fetch = mock(
      async () =>
        new Response(JSON.stringify({ error: { code: "expired", message: "This download link has expired" } }), {
          status: 404,
          headers: { "content-type": "application/json" },
        }),
    ) as unknown as typeof fetch

    render(<ShareFileView target={{ ...target, name: "clip.mp4", href: "/api/f/gone" }} />)

    const error = await waitFor(() => {
      const node = document.querySelector('[data-rn-shim="share-file-error"]')
      expect(node).toBeTruthy()
      return node!
    })
    expect(error.textContent).toBe("Link expired — ask for a new one")
    expect(document.querySelector("video")).toBeNull()
    expect(document.querySelector('[data-rn-shim="share-file-retry"]')).toBeTruthy()
  })

  test("a Markdown file opens on Preview with a Source toggle", async () => {
    respondWith("# Plan\n\nShip it.", { status: 200, headers: { "content-type": "text/markdown" } })

    render(<ShareFileView target={{ ...target, name: "plan.md", href: "/api/f/md" }} />)

    await waitFor(() => expect(document.querySelector('[data-testid="markdown-body"]')).toBeTruthy())
    expect(document.querySelector('[data-testid="markdown-body"]')!.textContent).toContain("Ship it.")

    const source = document.querySelector<HTMLElement>('[data-testid="file-view-md-mode-source"]')
    expect(source).toBeTruthy()
    fireEvent.click(source!)
    const editor = document.querySelector<HTMLElement>('[data-testid="code-editor"]')
    expect(editor!.textContent).toContain("Ship it.")
    expect(editor!.getAttribute("data-readonly")).toBe("true")
  })
})

/**
 * A local desktop `share_file` hands out a `file://` URL to a file on this
 * machine (SHO-302). A browser page cannot fetch that, so the viewer reads the
 * bytes from the session-guarded `/api/local-files` route by absolute path, and
 * the desktop gets Show in Finder / Open for the real file.
 */
describe("a file that is on this machine (local desktop share)", () => {
  const localTarget = {
    kind: "local" as const,
    href: "/api/local-files?path=%2FUsers%2Fme%2Fout%2Freport.pdf",
    name: "report.pdf",
    path: "/Users/me/out/report.pdf",
  }

  test("reads the file through the local route, never through file://", async () => {
    // This page is the desktop that holds the file, which is what a `file://`
    // share means: the app offers the local route and the shell actions, and
    // nothing is re-routed through a chat's runtime (SHO-625).
    installDesktopBridge()
    const calls: string[] = []
    globalThis.fetch = mock(async (input: any) => {
      calls.push(typeof input === "string" ? input : String(input?.url ?? input))
      return new Response("# Notes\n\nOn this disk.", {
        status: 200,
        headers: { "content-type": "text/markdown" },
      })
    }) as unknown as typeof fetch

    render(<ShareFileView target={{ ...localTarget, name: "notes.md" }} />)

    await waitFor(() =>
      expect(document.querySelector('[data-testid="markdown-body"]')!.textContent).toContain("On this disk."),
    )
    expect(calls[0]).toContain("/api/local-files?path=%2FUsers%2Fme%2Fout%2Freport.pdf")
    expect(calls[0]).not.toContain("file:")
  })

  test("Show in Finder and Open give the desktop shell the absolute path", async () => {
    const bridge = installDesktopBridge()
    respondWith("on this disk", { status: 200, headers: { "content-type": "text/plain" } })

    render(<ShareFileView target={{ ...localTarget, name: "notes.txt" }} />)

    const reveal = await waitFor(() => {
      const node = document.querySelector('[data-rn-shim="share-file-reveal"]')
      expect(node).toBeTruthy()
      return node as HTMLElement
    })
    fireEvent.click(reveal)
    await waitFor(() => expect(bridge.revealPath).toHaveBeenCalledWith("/Users/me/out/report.pdf"))

    const open = document.querySelector('[data-rn-shim="share-file-open-external"]') as HTMLElement
    expect(open).toBeTruthy()
    fireEvent.click(open)
    await waitFor(() => expect(bridge.openPath).toHaveBeenCalledWith("/Users/me/out/report.pdf"))
  })

  test("a file the desktop could not find says so instead of opening anything", async () => {
    installDesktopBridge({ revealPath: mock(async () => ({ ok: false, error: "file_not_found" })) })
    respondWith("on this disk", { status: 200, headers: { "content-type": "text/plain" } })

    render(<ShareFileView target={{ ...localTarget, name: "notes.txt" }} />)

    const reveal = await waitFor(() => {
      const node = document.querySelector('[data-rn-shim="share-file-reveal"]')
      expect(node).toBeTruthy()
      return node as HTMLElement
    })
    fireEvent.click(reveal)
    await waitFor(() => expect(document.body.textContent).toContain("File not found"))
  })

  test("Open on a file that can run a program says it was shown in its folder", async () => {
    installDesktopBridge({
      openPath: mock(async () => ({ ok: false, error: "executable_revealed" })),
    })
    respondWith("on this disk", { status: 200, headers: { "content-type": "text/plain" } })

    render(<ShareFileView target={{ ...localTarget, name: "notes.txt" }} />)

    const open = await waitFor(() => {
      const node = document.querySelector('[data-rn-shim="share-file-open-external"]')
      expect(node).toBeTruthy()
      return node as HTMLElement
    })
    fireEvent.click(open)
    await waitFor(() =>
      expect(document.body.textContent).toContain(
        "This file can run a program, so it was shown in",
      ),
    )
  })

  test("offers no Finder button on the web build, where there is no shell", async () => {
    respondWith("on this disk", { status: 200, headers: { "content-type": "text/plain" } })

    render(<ShareFileView target={{ ...localTarget, name: "notes.txt" }} />)

    await waitFor(() => expect(document.body.textContent).toContain("notes.txt"))
    expect(document.querySelector('[data-rn-shim="share-file-reveal"]')).toBeNull()
    expect(document.querySelector('[data-rn-shim="share-file-open-external"]')).toBeNull()
  })
})

/**
 * A zip (or a dmg, an exe) has nothing to render, so the pane must not read its
 * body: one one-byte range probe gives the size and the dead-link code, and the
 * Download streams the file when it is clicked (SHO-626).
 */
describe("a file with no preview", () => {
  function probeOnce(total: number, mime = "application/zip") {
    const requests: Array<{ url: string; range: string | null }> = []
    globalThis.fetch = mock(async (input: any, init?: RequestInit) => {
      requests.push({ url: String(input), range: new Headers(init?.headers ?? {}).get("range") })
      return new Response(null, {
        status: 206,
        headers: { "content-type": mime, "content-range": `bytes 0-0/${total}` },
      })
    }) as unknown as typeof fetch
    return requests
  }

  test("opens on one range probe and never downloads the archive", async () => {
    const requests = probeOnce(50 * 1024 * 1024)
    const blobs = stubBlobUrl()

    render(<ShareFileView target={{ ...target, name: "renders.zip", href: "/api/f/zip" }} />)

    await waitFor(() =>
      expect(document.querySelector('[data-rn-shim="share-file-download"]')).toBeTruthy(),
    )
    expect(requests.length).toBe(1)
    expect(requests[0]!.range).toBe("bytes=0-0")
    expect(blobs.length).toBe(0)
    expect(document.body.textContent).toContain("renders.zip")
    expect(document.body.textContent).toContain("50.0 MB")
  })

  test("a dead zip link still shows the API's code, not raw JSON", async () => {
    respondWith({ error: { code: "expired", message: "This download link has expired" } }, {
      status: 404,
      headers: { "content-type": "application/json" },
    })

    render(<ShareFileView target={{ ...target, name: "gone.zip", href: "/api/f/gone" }} />)

    const error = await waitFor(() => {
      const node = document.querySelector('[data-rn-shim="share-file-error"]')
      expect(node).toBeTruthy()
      return node!
    })
    expect(error.textContent).toBe("Link expired — ask for a new one")
    expect(document.querySelector('[data-rn-shim="share-file-download"]')).toBeNull()
  })

  test("a local zip on desktop reads nothing and keeps Show in Finder / Open", async () => {
    const bridge = installDesktopBridge()
    const requests: string[] = []
    globalThis.fetch = mock(async (input: any) => {
      requests.push(String(input))
      return new Response("zip-bytes", { status: 200 })
    }) as unknown as typeof fetch

    const local = {
      kind: "local" as const,
      href: "/api/local-files?path=%2FUsers%2Fme%2Fout%2Frenders.zip",
      name: "renders.zip",
      path: "/Users/me/out/renders.zip",
    }
    render(<ShareFileView target={local} />)

    await waitFor(() =>
      expect(document.querySelector('[data-rn-shim="share-file-download"]')).toBeTruthy(),
    )
    expect(document.querySelector('[data-rn-shim="share-file-reveal"]')).toBeTruthy()
    expect(document.querySelector('[data-rn-shim="share-file-open-external"]')).toBeTruthy()
    // The real file is on this disk: nothing is read to describe it.
    expect(requests).toEqual([])
    expect(bridge.revealPath).not.toHaveBeenCalled()
  })
})
