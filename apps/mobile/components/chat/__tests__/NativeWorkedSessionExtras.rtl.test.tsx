// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-722: the native *Worked* sheet no longer lists files the agent touched
 * — its **Tasks** section is the only thing left. Guards against the
 * "Changed files" heading (and the per-chat file-change store behind it)
 * creeping back into the sheet.
 */
import { afterEach, describe, expect, mock, test } from "bun:test"
import { cleanup, render, screen } from "@testing-library/react"
import { createElement } from "react"
import { createReactNativeMock } from "../../../test/react-native-mock"

mock.module("react-native", () => createReactNativeMock())
mock.module("@shogo/shared-ui/primitives", () => ({
  cn: (...a: unknown[]) => a.filter(Boolean).join(" "),
}))

const { TodoStateStoreContext, createTodoStateStore } = await import(
  "../../../lib/todo-state-store"
)
const { NativeWorkedSessionExtras } = await import("../NativeWorkedSessionExtras")

function withTodos() {
  const store = createTodoStateStore()
  store.registerWrite("todo-1", [
    { id: "1", content: "Read the card", status: "completed" },
    { id: "2", content: "Ship the fix", status: "in_progress" },
  ])
  return store
}

afterEach(cleanup)

describe("NativeWorkedSessionExtras", () => {
  test("renders the Tasks section with its progress summary", () => {
    const store = withTodos()
    render(
      createElement(
        TodoStateStoreContext.Provider,
        { value: store },
        createElement(NativeWorkedSessionExtras),
      ),
    )

    expect(screen.getByText("Tasks")).toBeTruthy()
    expect(screen.getByText("1/2 complete")).toBeTruthy()
    expect(screen.getByText("Ship the fix")).toBeTruthy()
  })

  test("has no Changed files section", () => {
    const store = withTodos()
    render(
      createElement(
        TodoStateStoreContext.Provider,
        { value: store },
        createElement(NativeWorkedSessionExtras),
      ),
    )

    expect(screen.queryByText("Changed files")).toBeNull()
    expect(screen.queryByText(/files? changed/i)).toBeNull()
  })

  test("renders nothing when there are no todos", () => {
    const store = createTodoStateStore()
    const { container } = render(
      createElement(
        TodoStateStoreContext.Provider,
        { value: store },
        createElement(NativeWorkedSessionExtras),
      ),
    )

    expect(container.textContent).toBe("")
  })
})
