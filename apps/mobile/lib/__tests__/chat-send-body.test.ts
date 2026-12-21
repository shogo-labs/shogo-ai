// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, test } from "bun:test"
import {
  buildChatSendBody,
  normalizePlanData,
  pageUrlOf,
  parseMessageOrigin,
} from "../chat-send-body"

const base = {
  chatSessionId: "session-1",
  chatSessionName: "",
  projectId: "project-1",
  focusedProjectId: "project-1",
  workspaceId: "workspace-1",
  userId: "user-1",
  agentMode: "claude-sonnet",
}

describe("buildChatSendBody", () => {
  test("carries the session and scope fields", () => {
    const body = buildChatSendBody({ ...base, clientTurnId: "ctid-1" })
    expect(body).toEqual(
      expect.objectContaining({
        chatSessionId: "session-1",
        chatSessionName: undefined,
        projectId: "project-1",
        workspaceId: "workspace-1",
        userId: "user-1",
        agentMode: "claude-sonnet",
        clientTurnId: "ctid-1",
      }),
    )
    expect(typeof body.timezone).toBe("string")
    expect("viewer" in body).toBe(false)
    expect("confirmedPlan" in body).toBe(false)
    expect("references" in body).toBe(false)
  })

  test("a confirmed plan is normalized", () => {
    const body = buildChatSendBody({
      ...base,
      confirmedPlan: {
        name: "Plan",
        overview: "",
        plan: "Steps",
        todos: undefined as never,
        filepath: "/nested/dir/feature.plan.md",
      },
    })
    expect(body.confirmedPlan).toEqual(
      expect.objectContaining({ todos: [], filepath: ".shogo/plans/feature.plan.md" }),
    )
  })

  test("drops empty references and lets extra override fields", () => {
    const body = buildChatSendBody({
      ...base,
      references: [],
      extra: { text: "wire text" },
    })
    expect("references" in body).toBe(false)
    expect(body.text).toBe("wire text")
  })

  test('sends an explicit supported reasoning effort', () => {
    const body = buildChatSendBody({ ...base, reasoningEffort: 'high' })
    expect(body.reasoningEffort).toBe('high')
  })

  test('strips invalid reasoning values and every Auto effort, including extra fields', () => {
    expect(buildChatSendBody({ ...base, reasoningEffort: 'turbo' as never }).reasoningEffort).toBeUndefined()
    expect(buildChatSendBody({
      ...base,
      agentMode: 'auto',
      reasoningEffort: 'high',
      extra: { reasoningEffort: 'xhigh' },
    }).reasoningEffort).toBeUndefined()
  })
})

describe("messageOrigin (SHO-708)", () => {
  test("a send is the person's own message unless it says otherwise", () => {
    expect(buildChatSendBody({ ...base }).messageOrigin).toBe("typed")
    expect(buildChatSendBody({ ...base, messageOrigin: "auto" }).messageOrigin).toBe("auto")
  })

  test("only the one known value survives a route param", () => {
    expect(parseMessageOrigin("auto")).toBe("auto")
    expect(parseMessageOrigin(["auto", "typed"])).toBe("auto")
    expect(parseMessageOrigin("typed")).toBeUndefined()
    expect(parseMessageOrigin("AUTO")).toBeUndefined()
    expect(parseMessageOrigin(undefined)).toBeUndefined()
  })
})

describe("pageUrl", () => {
  test("is the origin and the path, never the query or the hash", () => {
    expect(pageUrlOf({ origin: "https://studio.shogo.ai", pathname: "/projects/abc" })).toBe(
      "https://studio.shogo.ai/projects/abc",
    )
    // The query is dropped by construction: only these two fields are read.
    expect(
      pageUrlOf({
        origin: "https://studio.shogo.ai",
        pathname: "/billing",
        // @ts-expect-error a real Location carries more than the two fields used
        search: "?session_id=cs_secret",
        hash: "#thread",
      }),
    ).toBe("https://studio.shogo.ai/billing")
  })

  test("a missing origin or an empty path still gives one usable page", () => {
    expect(pageUrlOf({ pathname: "/agent" })).toBeUndefined()
    expect(pageUrlOf(null)).toBeUndefined()
    expect(pageUrlOf({ origin: "https://studio.shogo.ai" })).toBe("https://studio.shogo.ai/")
  })
})

describe("normalizePlanData", () => {
  test("rejects plan paths that aren't .plan.md files", () => {
    expect(normalizePlanData({ name: "P", overview: "", plan: "", todos: [], filepath: "../etc/passwd" }).filepath)
      .toBeUndefined()
  })
})
