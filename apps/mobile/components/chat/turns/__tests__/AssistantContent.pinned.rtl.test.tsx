// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Once a turn finishes, its work log folds under "Worked for X". Cards the user still has to act
 * on (a connection awaiting auth, an unanswered question, a plan) stay visible outside the fold.
 */
import { afterEach, describe, expect, mock, test } from "bun:test"
import { cleanup, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { createReactNativeMock } from "../../../../test/react-native-mock"

mock.module("react-native", () =>
  createReactNativeMock({
    Platform: { OS: "web", select: (s: any) => s.web ?? s.default },
  }),
)
mock.module("@shogo/shared-ui/primitives", () => ({
  cn: (...a: unknown[]) => a.filter(Boolean).join(" "),
}))

const stub = (label: string) => (props: any) =>
  createElement("div", { "data-rn-shim": label }, label, props.children)

mock.module("../WorkedForGroup", () => ({
  WorkedForGroup: ({ isExpanded, children }: any) =>
    createElement("div", null, "Worked for", isExpanded ? children : null),
}))
mock.module("../ConnectToolWidget", () => ({
  ConnectToolWidget: ({ toolkitName }: any) =>
    createElement("div", null, `Connect ${toolkitName}`),
  parseToolInstallResult: (r: unknown) => (typeof r === "object" ? r : null),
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
mock.module("../WriteFileWidget", () => ({ WriteFileWidget: stub("write") }))
mock.module("../EditFileWidget", () => ({ EditFileWidget: stub("edit") }))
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
mock.module("../../../../lib/native-phone-layout", () => ({
  useIsNativePhoneLayout: () => false,
  // Reached through the shared file body's Markdown renderer (SHO-165).
  usePhoneLayoutOverride: () => null,
  usePhoneLayout: () => false,
}))
mock.module("../../../../lib/agent-image-source", () => ({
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
/** Every checklist snapshot the turn handed the dock's Tasks panel store. */
const registeredTodos: Array<[string, unknown[]]> = []

mock.module("../../../../lib/todo-state-store", () => ({
  useTodoStateStore: () => ({
    setTodos: () => {},
    updateFromTool: () => {},
    registerWrite: (toolId: string, todos: unknown[]) => registeredTodos.push([toolId, todos]),
  }),
  parseTodos: (args: any) => (Array.isArray(args?.todos) ? args.todos : []),
}))
mock.module("../../../../lib/file-change-store", () => ({
  useFileChangeStore: () => ({ recordChange: () => {} }),
  classifyFileToolName: () => null,
  extractFilePath: () => null,
}))

const { AssistantContent } = await import("../AssistantContent")

function finishedMessage(parts: any[]) {
  return {
    id: "m1",
    role: "assistant",
    parts: [
      { type: "data-turn-timing", data: { startedAt: 1_000, completedAt: 9_000 } },
      ...parts,
    ],
  } as any
}

const connectNeedingAuth = {
  type: "dynamic-tool",
  toolCallId: "c1",
  toolName: "connect",
  state: "output-available",
  input: { integration: "github" },
  output: { authStatus: "needs_auth", authUrl: "https://auth.example", integration: "GitHub" },
}

const readFile = {
  type: "dynamic-tool",
  toolCallId: "r1",
  toolName: "read_file",
  state: "output-available",
  input: { path: "README.md" },
  output: "contents",
}

afterEach(cleanup)

describe("AssistantContent pinned work", () => {
  test("a connection awaiting auth stays visible after the turn folds", () => {
    render(
      createElement(AssistantContent, {
        message: finishedMessage([connectNeedingAuth, readFile, { type: "text", text: "Done" }]),
        isStreaming: false,
      }),
    )
    expect(screen.getByText("Worked for")).toBeTruthy()
    expect(screen.getByText("Connect GitHub")).toBeTruthy()
    expect(screen.getByText("Done")).toBeTruthy()
    expect(screen.queryByText("work-group")).toBeNull()
  })

  test("a publish refused by the Pro-plan gate shows the upgrade card after the turn folds", () => {
    const gatedPublish = {
      type: "dynamic-tool",
      toolCallId: "p1",
      toolName: "publish",
      state: "output-available",
      input: { subdomain: "my-site" },
      output: { error: "Publishing to a subdomain requires a Business (or higher) plan.", code: "plan_not_allowed" },
    }
    render(
      createElement(AssistantContent, {
        message: finishedMessage([readFile, gatedPublish, { type: "text", text: "You need Pro" }]),
        isStreaming: false,
      }),
    )
    expect(screen.getByText("Worked for")).toBeTruthy()
    expect(screen.getByText("publish-upgrade")).toBeTruthy()
  })

  test("ordinary work stays inside the fold", () => {
    render(
      createElement(AssistantContent, {
        message: finishedMessage([readFile, { type: "text", text: "All set" }]),
        isStreaming: false,
      }),
    )
    expect(screen.getByText("Worked for")).toBeTruthy()
    expect(screen.queryByText("work-group")).toBeNull()
    expect(screen.queryByText("Connect GitHub")).toBeNull()
  })

  test("a todo inside the run still feeds the dock's Tasks panel (SHO-574)", () => {
    registeredTodos.length = 0
    const todoWrite = {
      type: "dynamic-tool",
      toolCallId: "todo-1",
      toolName: "todo_write",
      state: "output-available",
      input: { todos: [{ content: "Ship it", status: "in_progress" }] },
      output: "ok",
    }
    render(
      createElement(AssistantContent, {
        message: {
          id: "m2",
          role: "assistant",
          parts: [{ type: "data-turn-start", data: { startedAt: 1_000 } }, readFile, todoWrite],
        } as any,
        isStreaming: true,
      }),
    )
    // Folded into the work run (the group renders, the standalone todo row does not)…
    expect(screen.getByText("work-group")).toBeTruthy()
    expect(screen.queryByText("todo")).toBeNull()
    // …and the checklist store got the snapshot regardless of grouping.
    expect(registeredTodos).toHaveLength(1)
    expect(registeredTodos[0]![0]).toBe("todo-1")
    expect(registeredTodos[0]![1]).toHaveLength(1)
  })
})
