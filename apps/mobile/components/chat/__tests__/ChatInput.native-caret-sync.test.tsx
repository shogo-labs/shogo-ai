// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * REGRESSION GUARD for a caret bug introduced by the `bde7ecf7e` "coalesce
 * ChatInput text-change bursts" fix, on NATIVE (iOS/Android) —
 * `ChatInput.web-caret-sync.test.tsx` covers the same regression on web,
 * since it turned out to affect both, not just native as first suspected.
 *
 * That fix deferred the `setInputValue` commit (and the mention/skill-picker
 * side effects) to `requestAnimationFrame` on EVERY keystroke, on every
 * platform, to stop a "Maximum update depth exceeded" crash (Sentry
 * JAVASCRIPT-REACT-3C) caused by bursts of `onChangeText` events piling up
 * while the JS/main thread was busy — see
 * `ChatInput.max-update-depth-repro.test.tsx`.
 *
 * But a controlled `TextInput`'s `value` prop echo landing even one frame
 * later than its `onChangeText` event breaks the caret: on native, the
 * view's own internal event-count bookkeeping desyncs and force-resets the
 * selection to the end of the text; a delayed echo can just as easily lose
 * the caret on web once some other re-render reconciles the controlled
 * `value` against a DOM node whose native selection already moved on. Since
 * the old fix deferred UNCONDITIONALLY, this reproduced on EVERY keystroke,
 * deterministically, not just under load — what a user described as "the
 * cursor always goes to the end after each letter typed" / "can only edit a
 * word one letter at a time".
 *
 * FIX: `handleChangeText` now commits synchronously by default (matching
 * pre-`bde7ecf7e` behavior, so the caret is never at risk) and only falls
 * back to the animation-frame-coalesced path once a `SYNC_BURST_LIMIT`
 * circuit breaker trips from genuinely many unyielded commits in a row —
 * ordinary typing never gets close to that limit. This test asserts the
 * native commit happens WITHOUT waiting for a `requestAnimationFrame` tick.
 *
 * Run: bun test components/chat/__tests__/ChatInput.native-caret-sync.test.tsx
 * (must run from apps/mobile/ so the bunfig happy-dom + RTL preload loads)
 */
// @ts-ignore Bun resolves this module at test runtime; app tsconfig does not include Bun ambient types.
import { afterEach, describe, expect, mock, test } from "bun:test"
import { resolve } from "node:path"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import React from "react"
import { createReactNativeMock, reactNativeMockBase } from "../../../test/react-native-mock"

const animationConfigs: Array<Record<string, unknown>> = []
/** Reports the field's height the way the platform does: iOS via `onLayout`. */
let latestReportHeight: ((height: number) => void) | undefined
let latestUsesContentSize = false

const Host = React.forwardRef<HTMLElement, any>(function Host(
  {
    accessibilityLabel,
    children,
    keyboardShouldPersistTaps: _keyboardShouldPersistTaps,
    onPress,
    style: _style,
    testID,
    ...props
  },
  ref,
) {
  return React.createElement(
    "div",
    {
      ...props,
      "aria-label": accessibilityLabel,
      "data-testid": testID,
      onClick: onPress ?? props.onClick,
      ref,
    },
    children,
  )
})

const TextInput = React.forwardRef<HTMLTextAreaElement, any>(function TextInput(
  {
    accessibilityLabel,
    blurOnSubmit: _blurOnSubmit,
    editable = true,
    multiline: _multiline,
    onChange,
    onChangeText,
    onContentSizeChange,
    onLayout,
    onKeyPress,
    onSelectionChange,
    onSubmitEditing,
    placeholderTextColor: _placeholderTextColor,
    returnKeyType: _returnKeyType,
    style: _style,
    testID,
    textAlignVertical: _textAlignVertical,
    ...props
  },
  ref,
) {
  latestUsesContentSize = !!onContentSizeChange
  latestReportHeight = onLayout
    ? (height) => onLayout({ nativeEvent: { layout: { height } } })
    : onContentSizeChange
      ? (height) => onContentSizeChange({ nativeEvent: { contentSize: { height } } })
      : undefined
  return (
    <textarea
      {...props}
      aria-label={accessibilityLabel}
      data-testid={testID}
      disabled={!editable}
      ref={ref}
      onChange={(event) => {
        onChange?.(event)
        onChangeText?.(event.currentTarget.value)
      }}
      onKeyDown={(event) => {
        const nativeEvent = { key: event.key, shiftKey: event.shiftKey }
        const wrappedEvent = {
          nativeEvent,
          preventDefault: () => event.preventDefault(),
        }
        onKeyPress?.(wrappedEvent)
        if (event.key === "Enter" && !event.shiftKey) {
          onSubmitEditing?.(wrappedEvent)
        }
      }}
      onSelect={(event) => {
        onSelectionChange?.({
          nativeEvent: {
            selection: {
              start: event.currentTarget.selectionStart,
              end: event.currentTarget.selectionEnd,
            },
            text: event.currentTarget.value,
          },
        })
      }}
    />
  )
})

// The key difference from the web-focused mock in
// `ChatInput.max-update-depth-repro.test.tsx`: `Platform.OS` is a native
// value here, exercising the synchronous (non-rAF) commit path.
mock.module("react-native", () =>
  createReactNativeMock({
    Animated: {
      ...reactNativeMockBase.Animated,
      timing: ((_: unknown, config: Record<string, unknown>) => {
        animationConfigs.push(config)
        return { start: (callback?: () => void) => callback?.() }
      }) as any,
    },
    Image: Host,
    Platform: { OS: "ios" },
    Pressable: Host,
    ScrollView: Host,
    Text: Host,
    TextInput,
    useWindowDimensions: () => ({ width: 390, height: 844 }),
    View: Host,
  }),
)

mock.module(resolve(import.meta.dir, "../../../lib/auth-client"), () => ({
  authClient: { getCookie: () => null },
  nativeSessionCookie: () => null,
  autoSignInLocally: async () => {},
}))

// Icons come from the shared stub that `test/testing-library.ts` preloads.
// A per-file `mock.module('lucide-react-native', …)` would narrow the module
// process-wide and strip every icon it omits for later test files.

mock.module("@shogo/shared-ui/primitives", () => ({
  cn: (...args: any[]) => args.filter(Boolean).join(" "),
}))

mock.module("@/components/ui/popover", () => ({
  Popover: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  PopoverBackdrop: () => null,
  PopoverContent: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
}))

mock.module("../../../lib/platform-config", () => ({
  usePlatformConfig: () => ({ features: { billing: false, ezMode: false } }),
}))

mock.module("../useVoiceInput", () => ({
  useVoiceInput: () => ({
    isBusy: false,
    isRecording: false,
    liveTranscript: "",
    start: mock(async () => {}),
    stop: mock(async () => {}),
  }),
}))

mock.module("../VoiceWaveform", () => ({ VoiceWaveform: () => null }))
mock.module("../AttachSourceSheet", () => ({ AttachSourceSheet: () => null }))
mock.module("../../../lib/native-attachment-picker", () => ({
  executeNativeAttachAction: () => {},
}))
mock.module("../ContextTracker", () => ({
  ContextTracker: () => null,
  // `ContextBreakdownPanel` (rendered by the dock's `ContextUsageDockPanel`,
  // now part of `ChatInput`'s tree) imports this alongside the component.
  formatTokenCount: (tokens: number) => String(tokens),
}))
mock.module("../../../lib/visible-models", () => ({
  resolveShortName: (modelId: string) => modelId,
  resolveTier: () => "economy",
}))
mock.module("../ModelPickerMenu", () => ({
  ModelPickerMenu: () => null,
  ComposerModelPicker: () => null,
  ModelPickerMenu: () => null,
  getNativeModelMenuWidth: () => 280,
}))
mock.module("../ComposerReasoningEffortPicker", () => ({ ComposerReasoningEffortPicker: () => null }))
mock.module("../FileViewerModal", () => ({ FileViewerModal: () => null }))
mock.module("../PastedTextChip", () => ({ PastedTextChip: () => null }))
mock.module("../../voice-mode/ChatBridgeContext", () => ({
  useChatBridgeOptional: () => null,
}))
mock.module("../turns/AskUserQuestionWidget", () => ({ AskUserQuestionWidget: () => null }))
mock.module("@shogo-ai/sdk/agent", () => ({
  AgentClient: class {
    getWorkspaceTree = mock(async () => [])
    searchFiles = mock(async () => [])
  },
}))
mock.module("../../../lib/agent-fetch", () => ({ agentFetch: fetch }))
mock.module("../ChatContext", () => ({ useChatContextSafe: () => null }))
mock.module("../EnvironmentPicker", () => ({ EnvironmentPicker: () => null }))
mock.module("../../../hooks/useWorkspaceExperience", () => ({
  useWorkspaceExperience: () => ({ kind: "team" }),
}))

const { ChatInput } = await import("../ChatInput")

afterEach(() => {
  cleanup()
  latestReportHeight = undefined
  animationConfigs.length = 0
})

function renderChatInput() {
  render(
    <ChatInput
      onSubmit={mock(() => {})}
      isPro
      ideMode
      ideContext={{ workspaceItems: [] } as any}
      ideFileSearch={mock(async () => [])}
      placeholder="Ask Shogo..."
    />,
  )
  return screen.getByTestId("project-composer-input") as HTMLTextAreaElement
}

describe("ChatInput — native caret regression guard", () => {
  test("animates prominent height changes and removes the placeholder while typing", async () => {
    const input = renderChatInput()
    const reportHeightBeforeTyping = latestReportHeight

    await act(async () => {
      fireEvent.change(input, { target: { value: "hello" } })
      reportHeightBeforeTyping?.(54)
      await new Promise((resolve) => setTimeout(resolve, 32))
    })

    expect(
      animationConfigs.some(
        (config) =>
          config.toValue === 54 &&
          config.duration === 200 &&
          config.useNativeDriver === false,
      ),
    ).toBe(true)

    // The placeholder must be removed from the tree as soon as text exists;
    // fading an overlaid label leaves a visible ghost during native
    // compositing.
    expect(screen.queryByText("Ask Shogo...")).toBeNull()
    expect(
      animationConfigs.some(
        (config) =>
          config.toValue === 0 &&
          config.duration === 150 &&
          config.useNativeDriver === true,
      ),
    ).toBe(true)

    await act(async () => {
      fireEvent.change(input, { target: { value: "" } })
      latestReportHeight?.(22)
      await new Promise((resolve) => setTimeout(resolve, 32))
    })

    expect(
      animationConfigs.some(
        (config) =>
          config.toValue === 24 &&
          config.duration === 200 &&
          config.useNativeDriver === false,
      ),
    ).toBe(true)
    expect(
      animationConfigs.some(
        (config) =>
          config.toValue === 1 &&
          config.duration === 150 &&
          config.useNativeDriver === true,
      ),
    ).toBe(true)
  })

  test("on iOS the field sizes itself and reports its laid-out height, not onContentSizeChange", () => {
    renderChatInput()
    expect(latestUsesContentSize).toBe(false)
    expect(latestReportHeight).toBeDefined()
  })

  test("coalesces repeated content-size measurements to the latest height", async () => {
    const input = renderChatInput()
    act(() => {
      fireEvent.change(input, { target: { value: "hello" } })
    })
    const reportHeight = latestReportHeight
    animationConfigs.length = 0

    act(() => {
      reportHeight?.(54)
      reportHeight?.(80)
    })

    expect(animationConfigs.some((config) => config.toValue === 54)).toBe(false)

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 32))
    })

    expect(animationConfigs.some((config) => config.toValue === 80)).toBe(true)
  })

  test("on native, each keystroke commits synchronously (no rAF delay) so the controlled value never lags the native view", async () => {
    const input = renderChatInput()

    act(() => {
      fireEvent.change(input, { target: { value: "hello" } })
    })
    // No `await`/timer tick here at all — if this were coalesced through
    // `requestAnimationFrame` (the web path), the controlled re-render
    // wouldn't have happened yet and this assertion would fail.
    expect(input.value).toBe("hello")

    act(() => {
      fireEvent.change(input, { target: { value: "hello world" } })
    })
    expect(input.value).toBe("hello world")
  })

  test("a mid-string edit's caret position is not clobbered by a later, out-of-sync re-render", async () => {
    const input = renderChatInput()

    act(() => {
      fireEvent.change(input, { target: { value: "hello world" } })
    })
    expect(input.value).toBe("hello world")

    // Insert "X" between "hello" and " world" (native browsers update the
    // DOM value + caret BEFORE dispatching the change event).
    act(() => {
      input.value = "helloX world"
      input.setSelectionRange(6, 6)
      fireEvent.change(input, { target: { value: "helloX world" } })
    })

    expect(input.value).toBe("helloX world")
    expect(input.selectionStart).toBe(6)
  })
})
