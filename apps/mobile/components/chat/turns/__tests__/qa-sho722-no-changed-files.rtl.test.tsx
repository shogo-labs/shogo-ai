// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-722: the chat dock no longer carries a "Changed files" panel, and
 * nothing registers file write/edit/delete tool parts into a per-chat
 * file-change store any more. Russell: "please remove the files changed from
 * the dock in the chat I dont want to track that anymore".
 *
 * Asserts on the real store's panel list (not just rendered text) so a
 * reintroduced `id: "changes"` descriptor fails this test even if its chip
 * text changes, and on the other dock panels still registering so the
 * removal didn't take the dock with it.
 */
import { afterEach, describe, expect, mock, test } from "bun:test"
import { act, cleanup, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { createReactNativeMock } from "../../../../test/react-native-mock"

mock.module("react-native", () =>
  createReactNativeMock({
    Platform: { OS: "web", select: (s: any) => s.web ?? s.default },
  } as any),
)
mock.module("@shogo/shared-ui/primitives", () => ({
  cn: (...a: unknown[]) => a.filter(Boolean).join(" "),
}))

const stub = (label: string) => (props: any) =>
  createElement("div", { "data-rn-shim": label }, label, props.children)

mock.module("../WorkedForGroup", () => ({
  WorkedForGroup: ({ children }: any) => createElement("div", null, children),
}))
mock.module("../ConnectToolWidget", () => ({
  ConnectToolWidget: stub("connect"),
  parseToolInstallResult: () => null,
}))
mock.module("../WorkGroup", () => ({ WorkGroup: stub("work-group") }))
mock.module("../CollapsibleToolGroup", () => ({ CollapsibleToolGroup: stub("collapsible") }))
mock.module("../InlineToolWidget", () => ({ InlineToolWidget: stub("inline-tool") }))
mock.module("../SubagentCard", () => ({ SubagentCard: stub("subagent") }))
mock.module("../ProjectCallCard", () => ({ ProjectCallCard: stub("project-call") }))
mock.module("../TeamCard", () => ({ TeamCard: stub("team") }))
mock.module("../ExecWidget", () => ({ ExecWidget: stub("exec") }))
mock.module("../AskUserQuestionWidget", () => ({
  AskUserQuestionBar: stub("ask-bar"),
  AskUserAskedRow: stub("ask-row"),
}))
mock.module("../TodoRow", () => ({ TodoRow: stub("todo") }))
mock.module("../ToolCallGroup", () => ({ ToolCallGroup: stub("tool-group") }))
mock.module("../PlanningStatusLine", () => ({ PlanningStatusLine: stub("planning") }))
mock.module("../GenerateImageWidget", () => ({ GenerateImageWidget: stub("gen-image") }))
mock.module("../FileDeliveryWidget", () => ({ FileDeliveryWidget: stub("file-delivery") }))
mock.module("../GeneratedImageGallery", () => ({ GeneratedImageGallery: stub("gallery") }))
mock.module("../BrowserWidget", () => ({ BrowserWidget: stub("browser") }))
mock.module("../ThinkingWidget", () => ({ ThinkingWidget: stub("thinking") }))
mock.module("../WriteFileWidget", () => ({ WriteFileWidget: stub("write-row") }))
mock.module("../EditFileWidget", () => ({ EditFileWidget: stub("edit-row") }))
mock.module("../PlanReferenceCard", () => ({ PlanReferenceCard: stub("plan-card") }))
mock.module("../PublishUpgradeCard", () => ({ PublishUpgradeCard: stub("publish-upgrade") }))
mock.module("../../ChatMarkdown", () => ({
  ChatMarkdown: ({ children }: any) => createElement("p", null, children),
}))
mock.module("../../ChatContext", () => ({ useChatContextSafe: () => null }))
mock.module("../../FileViewerModal", () => ({ FileViewerModal: () => null }))
mock.module("../../ImagePreviewModal", () => ({
  ChatImageContextMenu: () => null,
  ImagePreviewModal: () => null,
}))
mock.module("../../chatImageActions", () => ({
  downloadImage: () => {},
  isShogoDesktop: () => false,
}))
mock.module("../../../lib/agent-image-source", () => ({
  useAgentImageSource: (url: string) => ({ uri: url }),
  agentThumbnailUrl: (uri: string | null) => uri,
  useAgentImage: (uri: string | null) => ({
    source: uri ? { uri } : null,
    failed: false,
    retry: () => {},
    onImageError: () => false,
  }),
  getAgentImageSource: (url: string) => ({ uri: url }),
}))

const { createTodoStateStore, TodoStateStoreContext } = await import(
  "../../../../lib/todo-state-store"
)
const { createChatDockStore, ChatDockStoreContext } = await import(
  "../../../../lib/chat-dock-store"
)
const { AssistantContent } = await import("../AssistantContent")
const { ChecklistDockPanel } = await import("../../dock/panels/ChecklistDockPanel")

const writeTurn = {
  id: "m1",
  role: "assistant",
  parts: [
    { type: "data-turn-start", data: { startedAt: 1_000 } },
    {
      type: "dynamic-tool",
      toolCallId: "w1",
      toolName: "write_file",
      state: "output-available",
      input: { path: "apps/mobile/README.md" },
      output: "ok",
    },
    {
      type: "dynamic-tool",
      toolCallId: "e1",
      toolName: "edit_file",
      state: "output-available",
      input: { path: "apps/mobile/lib/thing.ts" },
      output: "ok",
    },
    {
      type: "dynamic-tool",
      toolCallId: "d1",
      toolName: "delete_file",
      state: "output-available",
      input: { path: "apps/mobile/lib/old.ts" },
      output: "ok",
    },
    { type: "text", text: "Done" },
  ],
} as any

function Harness({
  todoStore,
  dockStore,
}: {
  todoStore: ReturnType<typeof createTodoStateStore>
  dockStore: ReturnType<typeof createChatDockStore>
}) {
  return createElement(
    TodoStateStoreContext.Provider,
    { value: todoStore },
    createElement(
      ChatDockStoreContext.Provider,
      { value: dockStore },
      createElement(AssistantContent, { message: writeTurn, isStreaming: false }),
      createElement(ChecklistDockPanel),
    ),
  )
}

afterEach(cleanup)

describe("chat dock after a write/edit/delete turn", () => {
  test("registers no 'changes' panel and shows no Changed files text", async () => {
    const todoStore = createTodoStateStore()
    todoStore.registerWrite("todo-1", [
      { id: "1", content: "Read the card", status: "completed" },
    ])
    const dockStore = createChatDockStore()

    render(createElement(Harness, { todoStore, dockStore }))
    await act(async () => {
      await Promise.resolve()
    })

    const ids = dockStore.getPanels("status").map((p) => p.id)
    expect(ids).not.toContain("changes")
    // The other status panels are untouched by this removal.
    expect(ids).toContain("checklist")

    expect(screen.queryByText("Changed files")).toBeNull()
    expect(screen.queryByText(/files? changed/i)).toBeNull()

    // The checklist panel still carries its own summary off the todo store.
    const checklist = dockStore
      .getPanels("status")
      .find((p) => p.id === "checklist")!
    expect(checklist.title).toBe("Tasks")
    expect(checklist.summary).toBe("1/1 complete")
  })
})
