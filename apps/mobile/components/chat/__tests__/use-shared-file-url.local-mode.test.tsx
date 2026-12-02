// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-630 / SHO-492 — a `file://` share in the **local-mode web build**.
 *
 * That build has no `window.shogoDesktop` (it is a plain browser tab served by
 * this machine's API), so a rule keyed on the bridge answered "remote" and sent
 * the chip to `<agentUrl>/agent/workspace/download/…`. Nothing serves that
 * path, and the side pane opened empty — the regression QA caught in
 * `e2e/local/chat-local-file-links`. The rule is `isLocalMode()`: the API this
 * build talks to is the machine that minted the link, so it reads its own
 * `/api/local-files`.
 */
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test"
import { cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import { createReactNativeMock } from "../../../test/react-native-mock"

const API = "http://localhost:8002"

mock.module("react-native", () => createReactNativeMock({} as never))
mock.module("../../../lib/api-url", () => ({ API_URL: API }))

const { useSharedFileUrl } = await import("../use-shared-file-url")

const MAC_PATH = "/Users/me/Shogo/out/qa-win-code.md"
const HREF = `/api/local-files?path=${encodeURIComponent(MAC_PATH)}`

/** Renders the URL the resolver hands the viewer, as plain text. */
function Probe() {
  const route = useSharedFileUrl(
    { kind: "local", href: HREF, path: MAC_PATH },
    { workspaceId: "local-1" },
  )
  return createElement("div", { "data-testid": "route" }, JSON.stringify(route))
}

function resolvedUrl(): { url: string; remote: boolean } {
  const node = render(createElement(Probe)).container.querySelector('[data-testid="route"]')
  return JSON.parse(node?.textContent ?? "null")
}

const savedLocalMode = process.env.EXPO_PUBLIC_LOCAL_MODE

beforeEach(() => {
  delete (window as { shogoDesktop?: unknown }).shogoDesktop
})

afterEach(() => {
  cleanup()
  if (savedLocalMode === undefined) delete process.env.EXPO_PUBLIC_LOCAL_MODE
  else process.env.EXPO_PUBLIC_LOCAL_MODE = savedLocalMode
  delete (window as { shogoDesktop?: unknown }).shogoDesktop
})

describe("a local-mode web build with no desktop bridge", () => {
  test("reads the shared file from the machine it is talking to", () => {
    process.env.EXPO_PUBLIC_LOCAL_MODE = "true"

    expect(resolvedUrl()).toEqual({ url: `${API}${HREF}`, remote: false })
  })

  test("a hosted build still asks the workspace's runtime", () => {
    delete process.env.EXPO_PUBLIC_LOCAL_MODE

    const route = resolvedUrl()
    expect(route.remote).toBe(true)
    expect(route.url).toBe(
      `${API}/api/workspaces/local-1/agent-proxy/agent/workspace/download/${MAC_PATH}`,
    )
  })
})
