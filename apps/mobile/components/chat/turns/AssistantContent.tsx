// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * AssistantContent Component (React Native)
 *
 * Renders assistant message parts in order (text, tools, images interleaved).
 * Preserves the natural ordering from the AI SDK message.parts array.
 */

import { memo, useState, useCallback, useMemo, useRef, useEffect } from "react"
import { View, Text, Image, Pressable, Platform } from "react-native"
import { cn } from "@shogo/shared-ui/primitives"
import { FileText } from "lucide-react-native"
import type { UIMessage } from "@ai-sdk/react"
import { InlineToolWidget } from "./InlineToolWidget"
import { SubagentCard } from "./SubagentCard"
import { ProjectCallCard } from "./ProjectCallCard"
import { TeamCard } from "./TeamCard"
import { ExecWidget } from "./ExecWidget"
import { ConnectToolWidget, parseToolInstallResult } from "./ConnectToolWidget"
import { AskUserQuestionBar, AskUserAskedRow } from "./AskUserQuestionWidget"
import { askUserStreamVariant } from "./pendingQuestion"
import { TodoRow } from "./TodoRow"
import { ToolCallGroup } from "./ToolCallGroup"
import { WorkGroup } from "./WorkGroup"
import { fitChatImage } from "./image-sizing"
import { useNaturalImageSize } from "./image-natural-size"
import { useMeasuredWidth } from "./use-measured-width"
import { WorkedForGroup } from "./WorkedForGroup"
import { ContextCompactionDivider, ContextCompactingRow } from "./ContextCompactionDivider"
import { PlanningStatusLine } from "./PlanningStatusLine"
import { useDeferredBacklog } from "./use-deferred-backlog"
import type { MessagePart, GroupedMessagePart } from "./types"
import {
  groupWorkParts,
  partitionTurn,
  extractTurnTiming,
  isTodoTool,
  shouldShowPlanningStatus,
} from "./turnShaping"
import { buildFallbackWorkedLabel } from "./workSummary"
import { TASK_TOOL_NAMES, extractOrderedParts, type PartReuseCache } from "./messageParts"
import { useChatContextSafe } from "../ChatContext"
import { resolveChatAttachmentUrl } from "../../../lib/chat-attachment-url"
import { ChatMarkdown } from "../ChatMarkdown"
import { GenerateImageWidget } from "./GenerateImageWidget"
import { GenerateVideoWidget } from "./GenerateVideoWidget"
import { FileDeliveryWidget } from "./FileDeliveryWidget"
import { GeneratedImageGallery } from "./GeneratedImageGallery"
import { BrowserWidget } from "./BrowserWidget"
import { ThinkingWidget } from "./ThinkingWidget"
import { WriteFileWidget } from "./WriteFileWidget"
import { EditFileWidget } from "./EditFileWidget"
import type { PlanData } from "../PlanCard"
import { PlanReferenceCard } from "./PlanReferenceCard"
import { PublishUpgradeCard } from "./PublishUpgradeCard"
import { isPublishPlanGate } from "./publish-plan-gate"
import { extractPlanFilepath } from "./plan-tool"
import { useIsNativePhoneLayout } from "../../../lib/native-phone-layout"
import { subagentStreamStore } from "../../../lib/subagent-stream-store"
import {
  useTodoStateStore,
  parseTodos as parseTodosForStore,
} from "../../../lib/todo-state-store"
import {
  useFileChangeStore,
  classifyFileToolName,
  extractFilePath,
} from "../../../lib/file-change-store"
import { logScreencast } from "../../../lib/screencast-debug"
import { FileViewerModal } from "../FileViewerModal"
import { useChatShareFileOpener } from "../share-file-context"
import { parseInAppFileHref } from "../../../lib/share-file-links"
import { ChatImageContextMenu, ImagePreviewModal } from "../ImagePreviewModal"
import { downloadImage, isShogoDesktop } from "../chatImageActions"
import { agentThumbnailUrl, useAgentImage } from "../../../lib/agent-image-source"
import { useNearViewport } from "../../../lib/near-viewport"
import {
  remoteProjectPathMap,
  resolveTurnFilePath,
} from "../remote-project-paths"
import { openExternalLink } from "../../../lib/open-external-link";
import { decodeDataUrlText } from "../../../lib/data-url";

/**
 * Throttle a streaming value so heavy downstream work (markdown parsing, part
 * extraction, JSX reconciliation for tool widgets) only fires at ~`intervalMs`
 * cadence instead of on every token. When `throttle` flips false (stream
 * ended), the latest value is flushed synchronously so the final snapshot is
 * always pixel-correct.
 *
 * The component's render function still runs on every parent re-render (cheap),
 * but any `useMemo`/`memo` keyed on the returned throttled value gets its
 * cached result back, which is where the per-token 50–260ms cost was
 * concentrated (Streamdown re-parsing the full message text per character).
 */
const STREAMING_THROTTLE_MS = 50

/**
 * Hold a boolean's previous `true` for `delayMs` after it transitions to
 * `false`. Rising edges (`false` → `true`) are instantaneous, so a fresh
 * tool call relights the "streaming" state immediately, but the falling
 * edge waits — preventing the Editing… / Exploring… header from
 * flickering to its summary form during the brief gap between
 * consecutive tool calls in the same agent turn.
 */
function useDelayedFalse(value: boolean, delayMs: number): boolean {
  const [stable, setStable] = useState(value)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    if (value) {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      if (!stable) setStable(true)
      return
    }
    if (!stable) return
    if (timerRef.current !== null) return
    timerRef.current = setTimeout(() => {
      timerRef.current = null
      setStable(false)
    }, delayMs)
  }, [value, delayMs, stable])

  useEffect(
    () => () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current)
      }
    },
    [],
  )

  return stable
}

function useThrottledWhileStreaming<T>(value: T, isStreaming: boolean): T {
  const [throttled, setThrottled] = useState<T>(value)
  const lastEmitAtRef = useRef(0)
  const pendingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const latestValueRef = useRef(value)
  latestValueRef.current = value

  useEffect(() => {
    if (!isStreaming) {
      if (pendingTimerRef.current !== null) {
        clearTimeout(pendingTimerRef.current)
        pendingTimerRef.current = null
      }
      lastEmitAtRef.current = performance.now()
      setThrottled(value)
      return
    }

    const now = performance.now()
    const elapsed = now - lastEmitAtRef.current
    if (elapsed >= STREAMING_THROTTLE_MS) {
      lastEmitAtRef.current = now
      setThrottled(value)
      return
    }

    if (pendingTimerRef.current === null) {
      pendingTimerRef.current = setTimeout(() => {
        pendingTimerRef.current = null
        lastEmitAtRef.current = performance.now()
        setThrottled(latestValueRef.current)
      }, STREAMING_THROTTLE_MS - elapsed)
    }
  }, [value, isStreaming])

  useEffect(
    () => () => {
      if (pendingTimerRef.current !== null) {
        clearTimeout(pendingTimerRef.current)
      }
    },
    [],
  )

  return throttled
}

export interface AssistantContentProps {
  message: UIMessage
  isStreaming?: boolean
  className?: string
  /**
   * Render only the work log, flat, with no "Worked for X" header and no final text. For hosts
   * that supply their own header and show the final message themselves (team chat).
   */
  bare?: boolean
}

const TEAM_TOOL_NAMES = new Set(["team_create"])

const GROUP_FALLING_EDGE_DELAY_MS = 1500

function isItemActive(item: MessagePart): boolean {
  if (item.type === "tool") return item.tool.state === "streaming"
  if (item.type === "reasoning") return item.isStreaming
  return false
}

/** Tools whose result card shows the produced image (same result shape as generate_image). */
const IMAGE_RESULT_TOOL_NAMES = new Set(["generate_image"])

function isGeneratedImagePart(part: GroupedMessagePart): boolean {
  return (
    part.type === "image-gallery" ||
    (part.type === "tool" &&
      (IMAGE_RESULT_TOOL_NAMES.has(part.tool.toolName) || part.tool.toolName === "generate_video"))
  )
}

const INSTALL_TOOL_NAMES = new Set(["connect", "tool_install", "mcp_install"])

/** Parts that stay visible after the turn folds under "Worked for X": images and cards the user acts on. */
function isPinnedWorkPart(part: GroupedMessagePart): boolean {
  if (isGeneratedImagePart(part)) return true
  if (part.type !== "tool") return false
  const { toolName, state, result } = part.tool
  if (INSTALL_TOOL_NAMES.has(toolName) && state === "success") {
    const installResult = parseToolInstallResult(result)
    return installResult?.authStatus === "needs_auth" && !!installResult.authUrl
  }
  if (toolName === "ask_user") return askUserStreamVariant(result) === "bar"
  if (isPublishPlanGate(part.tool)) return true
  return toolName === "create_plan" || toolName === "update_plan"
}

interface GroupSlotProps {
  items: MessagePart[]
  id: string
  messageIsStreaming: boolean
  isLastGroup: boolean
  isExpanded?: boolean
  onToggle?: () => void
}

// Slot intentionally does NOT thread a controlled `isExpanded`/`onToggle`
// down by default — it lets `CollapsibleToolGroup` run in its
// uncontrolled mode so the label keeps updating live (present tense,
// ticking counts) while `stableActive` is true, and flips to the past
// tense + diff badge once it falls. The user can still toggle the
// chevron to override during either phase (an explicit `onToggle` is
// honored so an already-expanded row stays expanded across renders).
const WorkGroupSlot = memo(function WorkGroupSlot({
  items,
  messageIsStreaming,
  isLastGroup,
  isExpanded,
  onToggle,
}: GroupSlotProps) {
  const isAnyItemActive = items.some(isItemActive)
  const rawActive = isAnyItemActive || (messageIsStreaming && isLastGroup)
  const stableActive = useDelayedFalse(rawActive, GROUP_FALLING_EDGE_DELAY_MS)
  return (
    <WorkGroup
      items={items}
      isStreaming={stableActive}
      isExpanded={isExpanded}
      onToggle={onToggle}
    />
  )
})

function ImageThumbnail({
  url,
  mediaType,
  index,
}: {
  url: string
  mediaType: string
  index: number
}) {
  const [hasError, setHasError] = useState(false)
  const [showModal, setShowModal] = useState(false)
  // A workspace image paints its 640 px preview; the viewer below opens the
  // original (SHO-620). Loading waits until the tile is near the screen.
  const gate = useNearViewport()
  const image = useAgentImage(agentThumbnailUrl(url), { visible: gate.visible })
  const naturalSize = useNaturalImageSize(image.source?.uri ?? url)
  // The message column's width, not the window's: a side pane is narrower.
  const column = useMeasuredWidth()
  const box = fitChatImage({
    naturalWidth: naturalSize.size?.width,
    naturalHeight: naturalSize.size?.height,
    containerWidth: column.width,
  })
  const [contextMenu, setContextMenu] = useState<{
    x: number
    y: number
  } | null>(null)

  const handlePress = useCallback(() => {
    setShowModal(true)
  }, [])

  const handleContextMenu = useCallback((event: any) => {
    // The custom right-click menu is desktop-only; on web we let the browser
    // show its native context menu.
    if (!isShogoDesktop()) return
    event.preventDefault?.()
    event.stopPropagation?.()
    const nativeEvent = event.nativeEvent ?? event
    setContextMenu({
      x: nativeEvent.clientX ?? 0,
      y: nativeEvent.clientY ?? 0,
    })
  }, [])

  const handleDownloadImage = useCallback(() => {
    void downloadImage(url, `image-attachment-${index + 1}`, mediaType)
  }, [index, mediaType, url])

  if (hasError || image.failed) {
    return (
      <Pressable
        onPress={() => {
          setHasError(false)
          image.retry()
        }}
        accessibilityRole="button"
        accessibilityLabel={`Retry image attachment ${index + 1}`}
        className="max-w-[200px] rounded-md border border-border bg-muted p-2"
      >
        <Text className="text-xs text-muted-foreground">
          Failed to load image — tap to retry
        </Text>
      </Pressable>
    )
  }

  return (
    <>
      <View ref={gate.ref as any} onLayout={column.onLayout}>
        <Pressable
          onPress={handlePress}
          {...(Platform.OS === "web"
            ? ({ onContextMenu: handleContextMenu } as any)
            : {})}
          testID="image-thumbnail"
          accessibilityRole="button"
          accessibilityLabel={`Open image attachment ${index + 1}`}
          accessibilityHint="Opens a larger preview."
          className={cn(
            "self-start",
            Platform.OS === "web" && "cursor-zoom-in",
          )}
        >
          {image.source ? (
            <Image
              source={image.source}
              className="rounded-md"
              resizeMode={box.cropped ? "cover" : "contain"}
              accessibilityLabel={`Image attachment ${index + 1}`}
              onError={() => {
                if (!image.onImageError()) setHasError(true)
              }}
              onLoad={naturalSize.onLoad}
              style={{ width: box.width, height: box.height }}
            />
          ) : null}
        </Pressable>
      </View>
      <ImagePreviewModal
        visible={showModal}
        onClose={() => setShowModal(false)}
        url={url}
        mediaType={mediaType}
        title={`Image attachment ${index + 1}`}
        alt={`Image attachment ${index + 1}`}
      />
      {contextMenu ? (
        <ChatImageContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onDownload={handleDownloadImage}
          onClose={() => setContextMenu(null)}
        />
      ) : null}
    </>
  )
}

function FileThumbnail({
  url,
  mediaType,
  index,
}: {
  url: string
  mediaType: string
  index: number
}) {
  const [showModal, setShowModal] = useState(false)
  const [fileContent, setFileContent] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)

  const label = mediaType.includes("pdf")
    ? "PDF"
    : mediaType.split("/").pop()?.toUpperCase() || "FILE"

  const isTextLike =
    mediaType.startsWith("text/") ||
    mediaType.includes("json") ||
    mediaType.includes("xml") ||
    mediaType.includes("javascript") ||
    mediaType.includes("yaml")

  // A stored attachment is a file the app already serves: open it in the app's
  // own viewer rather than a browser tab (SHO-80).
  const openShareFile = useChatShareFileOpener()
  const servedFile = useMemo(() => parseInAppFileHref(url), [url])
  const openFile = useCallback(() => {
    if (servedFile && openShareFile) openShareFile(servedFile)
    else void openExternalLink(url)
  }, [openShareFile, servedFile, url])

  const handlePress = useCallback(async () => {
    // A `data:` URL is the file itself, not an address: Android throws on it
    // (`Could not open URL 'data:…'`, SHOGO-ANDROID-1D), so the bytes are
    // decoded here and shown in the app's own viewer (SHO-436).
    const inline = decodeDataUrlText(url)
    if (inline) {
      setFileContent(inline.text)
      setShowModal(true)
      return
    }
    if (!isTextLike) {
      openFile()
      return
    }
    if (fileContent !== null) {
      setShowModal(true)
      return
    }
    setLoading(true)
    try {
      const res = await fetch(url)
      const text = await res.text()
      setFileContent(text)
      setShowModal(true)
    } catch {
      openFile()
    } finally {
      setLoading(false)
    }
  }, [url, isTextLike, fileContent, openFile])

  return (
    <>
      <Pressable
        onPress={handlePress}
        className="flex-row items-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-2"
        accessibilityLabel={`File attachment ${index + 1}: ${label}`}
        accessibilityRole="button"
      >
        <FileText size={16} className="text-muted-foreground" />
        <Text className="text-xs text-muted-foreground">
          {loading ? "Loading…" : `${label} · Tap to view`}
        </Text>
      </Pressable>
      {fileContent !== null && (
        <FileViewerModal
          visible={showModal}
          onClose={() => setShowModal(false)}
          content={fileContent}
          title={`${label} File`}
          kind={mediaType.includes("json") ? "json" : "plain"}
        />
      )}
    </>
  )
}

/**
 * Memoized: markdown + tool-widget rendering is the single most expensive
 * part of a chat turn. Re-rendering prior turns on every streaming-token
 * delta, MobX reaction, or parent tab-switch was the primary source of the
 * 700ms+ click-handler blocks.
 */
export const AssistantContent = memo(
  function AssistantContent({
    message,
    isStreaming = false,
    className,
    bare = false,
  }: AssistantContentProps) {
    const chatContext = useChatContextSafe()
    const nativePhone = useIsNativePhoneLayout()

    const [expandedTools, setExpandedTools] = useState<Set<string>>(new Set())

    const toggleTool = useCallback((toolId: string) => {
      setExpandedTools((prev) => {
        const next = new Set(prev)
        if (next.has(toolId)) {
          next.delete(toolId)
        } else {
          next.add(toolId)
        }
        return next
      })
    }, [])

    const toggleCacheRef = useRef<Map<string, () => void>>(new Map())

    // Holding a joined turn costs one object per part it already had, not one
    // per part per commit (SHO-306). Both caches are plain identity reuse: a
    // part that is still the same raw object, and a group whose items are still
    // the same parts, keep the object they had last commit, so the memoised row
    // they are handed bails out of this commit.
    const partReuseRef = useRef<PartReuseCache>(new WeakMap())
    const groupedReuseRef = useRef<GroupedMessagePart[] | undefined>(undefined)
    const getToggle = useCallback(
      (id: string) => {
        let fn = toggleCacheRef.current.get(id)
        if (!fn) {
          fn = () => toggleTool(id)
          toggleCacheRef.current.set(id, fn)
        }
        return fn
      },
      [toggleTool],
    )

    // Per-chat TodoWrite store, provided by the enclosing ChatPanel so
    // sibling tabs don't share `latestTodos` / `orderedToolIds`.
    const todoStateStore = useTodoStateStore()
    // Per-chat changed-files store feeding the dock's "Changes" panel — see
    // file-change-store.ts for why this uses the canonical write_file /
    // edit_file / delete_file names rather than ChatPanel's legacy helper.
    const fileChangeStore = useFileChangeStore()

    // Throttle the streaming message to ~30fps so markdown re-parsing and part
    // extraction don't run per-token. When streaming ends, the final value is
    // flushed immediately so the committed UI is always exact.
    const throttledMessage = useThrottledWhileStreaming(message, isStreaming)

    const orderedParts = useMemo(
      () => extractOrderedParts(throttledMessage, partReuseRef.current, { streaming: isStreaming }),
      [throttledMessage, isStreaming],
    )

    // Populate subagentStreamStore from agent_spawn tool results for the Agents panel
    useEffect(() => {
      // A work log shown inside a channel is read-only history; it must not feed a project's panels.
      if (bare) return
      for (const part of orderedParts) {
        if (part.type === "tool" && isTodoTool(part.tool.toolName)) {
          const todos = parseTodosForStore(part.tool.args)
          if (todos.length > 0) {
            todoStateStore.registerWrite(part.tool.id, todos)
          }
          continue
        }
        if (part.type === "tool") {
          const fileKind = classifyFileToolName(part.tool.toolName)
          if (fileKind && part.tool.state === "success") {
            const path = extractFilePath(
              part.tool.args as Record<string, unknown> | undefined,
            )
            if (path)
              fileChangeStore.registerChange(part.tool.id, path, fileKind)
          }
        }
        if (part.type !== "tool" || !TASK_TOOL_NAMES.has(part.tool.toolName))
          continue
        const tool = part.tool
        const args = tool.args as Record<string, unknown> | undefined
        const agentType =
          (args?.subagent_type as string) ?? (args?.type as string) ?? "task"
        const description =
          (args?.description as string) ?? (args?.prompt as string) ?? ""
        const isDone = tool.state === "success"
        const isError = tool.state === "error"
        subagentStreamStore.init(tool.id, {
          agentId: tool.id,
          agentType,
          description,
          status: isError ? "error" : isDone ? "completed" : "running",
        })
        const resultParts = (tool.result as any)?.parts as any[] | undefined
        if (resultParts?.length) {
          subagentStreamStore.setParts(tool.id, resultParts)
        }
        // Capture the AgentManager instance id from the preliminary/final tool output
        // so the Agents panel can open the live browser screencast for this run.
        // Skip if we've already captured it — session restores replay every
        // historical agent_spawn tool part and we don't want to spam logs or
        // re-notify the store on every load.
        const instanceId = (tool.result as any)?.instance_id as
          string | undefined
        const existing = subagentStreamStore.get(tool.id)
        if (instanceId && existing?.instanceId !== instanceId) {
          logScreencast(
            `[screencast] AssistantContent capture instance_id toolId=${tool.id} ` +
              `instanceId=${instanceId}`,
          )
          subagentStreamStore.setInstanceId(tool.id, instanceId)
        }
        const model = (tool.result as any)?.model as string | undefined
        if (model && existing?.model !== model) {
          subagentStreamStore.setModel(tool.id, model)
        }
      }
    }, [bare, orderedParts, todoStateStore, fileChangeStore])

    const groupedParts = useMemo(() => {
      const next = groupWorkParts(orderedParts, groupedReuseRef.current)
      groupedReuseRef.current = next
      return next
    }, [orderedParts])

    const { workLog, finalSegment } = useMemo(
      () => partitionTurn(groupedParts),
      [groupedParts],
    )

    const timing = useMemo(() => extractTurnTiming(message), [message])
    const hiddenWork = useDeferredBacklog(workLog.length, isStreaming)

    const lastGroupId = useMemo(() => {
      const last = groupedParts[groupedParts.length - 1]
      return last && (last.type === "work-group" || last.type === "tool-group")
        ? last.id
        : null
    }, [groupedParts])

    // Only the turn's last part can still grow; earlier text parts are final
    // and render as static markdown.
    const streamingTextPartId = useMemo(() => {
      if (!isStreaming) return null
      const last = orderedParts[orderedParts.length - 1]
      return last?.type === "text" ? last.id : null
    }, [orderedParts, isStreaming])

    const showPlanningStatus = useMemo(
      () => shouldShowPlanningStatus(orderedParts, isStreaming),
      [orderedParts, isStreaming],
    )

    const collapsibleWorkParts = useMemo(
      () => workLog.filter((part) => !isPinnedWorkPart(part)),
      [workLog],
    )

    const fallbackWorkedLabel = useMemo(
      () => buildFallbackWorkedLabel(collapsibleWorkParts),
      [collapsibleWorkParts],
    )

    // A file this turn wrote in another project comes back as that project's
    // own relative path; its reply says the same path, which resolves nowhere
    // here. Place it in the project the turn wrote it in (SHO-247).
    const projectPaths = useMemo(
      () => remoteProjectPathMap(orderedParts, chatContext?.resolveProjectRef),
      [orderedParts, chatContext?.resolveProjectRef],
    )
    const openFileForTurn = useMemo(() => {
      const open = chatContext?.openFile
      if (!open) return undefined
      return (path: string) => open(resolveTurnFilePath(path, projectPaths))
    }, [chatContext?.openFile, projectPaths])
    const fileExistsForTurn = useMemo(() => {
      const exists = chatContext?.fileExists
      if (!exists) return undefined
      return (path: string) => exists(resolveTurnFilePath(path, projectPaths))
    }, [chatContext?.fileExists, projectPaths])

    if (groupedParts.length === 0) {
      return null
    }

    function renderPart(part: GroupedMessagePart, index: number) {
      if (part.type === "reasoning") {
        // Streaming reasoning renders as the turn-level "Planning next
        // moves" status line instead of a live ThinkingWidget — see
        // `shouldShowPlanningStatus`. Once it completes it becomes the
        // collapsed "Thought briefly" / "Thought for Ns" row.
        if (part.isStreaming) return null
        return (
          <ThinkingWidget
            key={part.id}
            text={part.text}
            isStreaming={false}
            durationSeconds={part.durationSeconds}
          />
        )
      }

      if (part.type === "text") {
        return (
          <View key={part.id}>
            <ChatMarkdown
              isStreaming={part.id === streamingTextPartId}
              onFilePress={openFileForTurn}
              fileExists={fileExistsForTurn}
            >
              {part.text}
            </ChatMarkdown>
          </View>
        )
      }

      if (part.type === "work-group") {
        return (
          <WorkGroupSlot
            key={part.id}
            items={part.items}
            id={part.id}
            messageIsStreaming={isStreaming}
            isLastGroup={part.id === lastGroupId}
            isExpanded={expandedTools.has(part.id)}
            onToggle={getToggle(part.id)}
          />
        )
      }

      if (part.type === "tool-group") {
        return (
          <ToolCallGroup
            key={part.id}
            toolName={part.toolName}
            tools={part.tools}
            isExpanded={expandedTools.has(part.id)}
            onToggle={getToggle(part.id)}
          />
        )
      }

      if (part.type === "image-gallery") {
        return <GeneratedImageGallery key={part.id} tools={part.tools} />
      }

      if (part.type === "compaction") {
        return <ContextCompactionDivider key={part.id} part={part} />
      }

      if (part.type === "compaction-pending") {
        return <ContextCompactingRow key={part.id} chunks={part.chunks} />
      }

      if (part.type === "tool") {
        if (TEAM_TOOL_NAMES.has(part.tool.toolName)) {
          return <TeamCard key={part.id} tool={part.tool} />
        }

        if (TASK_TOOL_NAMES.has(part.tool.toolName)) {
          return <SubagentCard key={part.id} tool={part.tool} />
        }

        if (part.tool.toolName === "project_call") {
          return <ProjectCallCard key={part.id} tool={part.tool} />
        }

        if (part.tool.toolName === "ask_user") {
          // While pending, the interactive answer UI is attached above the
          // chat input. The stream only shows a small collapsed bar that
          // scrolls to that widget when tapped.
          if (askUserStreamVariant(part.tool.result) === "bar") {
            return (
              <AskUserQuestionBar
                key={part.id}
                tool={part.tool}
                onPress={() => chatContext?.focusPendingQuestion?.()}
              />
            )
          }

          // Answered: the full recap is rendered in the subsequent user
          // turn. Keep only a compact historical marker here.
          return <AskUserAskedRow key={part.id} tool={part.tool} />
        }

        if (isTodoTool(part.tool.toolName)) {
          return <TodoRow key={part.id} tool={part.tool} />
        }

        if (
          (part.tool.toolName === "connect" ||
            part.tool.toolName === "tool_install" ||
            part.tool.toolName === "mcp_install") &&
          part.tool.state === "success"
        ) {
          const installResult = parseToolInstallResult(part.tool.result)
          if (
            installResult?.authStatus === "needs_auth" &&
            installResult?.authUrl
          ) {
            return (
              <ConnectToolWidget
                key={part.id}
                toolkitName={installResult.integration || "Service"}
                authUrl={installResult.authUrl}
                toolCount={installResult.toolCount || 0}
              />
            )
          }
        }

        if (IMAGE_RESULT_TOOL_NAMES.has(part.tool.toolName)) {
          return <GenerateImageWidget key={part.id} tool={part.tool} />
        }

        if (part.tool.toolName === "generate_video") {
          return <GenerateVideoWidget key={part.id} tool={part.tool} />
        }

        if (part.tool.toolName === "share_file") {
          return <FileDeliveryWidget key={part.id} tool={part.tool} />
        }

        if (isPublishPlanGate(part.tool)) {
          return <PublishUpgradeCard key={part.id} tool={part.tool} />
        }

        if (
          part.tool.toolName === "create_plan" ||
          part.tool.toolName === "update_plan"
        ) {
          const args = part.tool.args as Record<string, unknown> | undefined
          const pendingPlan = chatContext?.pendingPlan
          const confirmedPlan = chatContext?.confirmedPlan
          const toolCallId = part.id
          const matchesTool = (plan?: PlanData | null) => {
            if (!plan) return false
            if (plan.toolCallId && plan.toolCallId === toolCallId) return true
            if (
              plan.filepath &&
              args?.filepath &&
              plan.filepath === args.filepath
            )
              return true
            return (
              part.tool.toolName === "create_plan" &&
              !plan.toolCallId &&
              !plan.filepath &&
              plan.name === args?.name &&
              plan.plan === args?.plan
            )
          }
          const matchingPendingPlan = matchesTool(pendingPlan)
            ? pendingPlan
            : null
          const matchingConfirmedPlan = matchesTool(confirmedPlan)
            ? confirmedPlan
            : null
          const planData: PlanData | null =
            matchingPendingPlan ??
            matchingConfirmedPlan ??
            (args
              ? {
                  name: (args.name as string) ?? "Plan",
                  overview: (args.overview as string) ?? "",
                  plan: (args.plan as string) ?? "",
                  todos: (args.todos as PlanData["todos"]) ?? [],
                  filepath: args.filepath as string | undefined,
                  toolCallId,
                }
              : null)
          if (!planData) return null
          const isConfirmed =
            !!matchingConfirmedPlan &&
            ((matchingConfirmedPlan.toolCallId &&
              matchingConfirmedPlan.toolCallId === toolCallId) ||
              (!!matchingConfirmedPlan.filepath &&
                matchingConfirmedPlan.filepath === planData.filepath))
          const planFilepath =
            planData.filepath ??
            (typeof args?.filepath === "string" ? args.filepath : undefined) ??
            extractPlanFilepath(part.tool.result)
          // Native: the live pending plan is the oval above the composer, not a
          // second card in the transcript.
          if (nativePhone && matchingPendingPlan) return null
          return (
            <PlanReferenceCard
              key={part.id}
              plan={planData}
              isConfirmed={isConfirmed}
              isUpdate={part.tool.toolName === "update_plan"}
              isStreaming={part.tool.state === "streaming"}
              onViewPlan={
                chatContext?.openPlan
                  ? () => chatContext.openPlan?.(planFilepath ?? null)
                  : undefined
              }
              onBuild={isConfirmed ? null : chatContext?.buildPlan}
              selectedModel={chatContext?.selectedModel}
            />
          )
        }

        if (part.tool.toolName === "exec" || part.tool.toolName === "Bash") {
          return (
            <ExecWidget
              key={part.id}
              tool={part.tool}
              isExpanded={expandedTools.has(part.id)}
              onToggle={getToggle(part.id)}
            />
          )
        }

        if (
          part.tool.toolName === "write_file" ||
          part.tool.toolName === "Write"
        ) {
          return (
            <WriteFileWidget
              key={part.id}
              tool={part.tool}
              isExpanded={expandedTools.has(part.id)}
              onToggle={getToggle(part.id)}
            />
          )
        }

        if (
          part.tool.toolName === "edit_file" ||
          part.tool.toolName === "Edit" ||
          part.tool.toolName === "StrReplace"
        ) {
          return (
            <EditFileWidget
              key={part.id}
              tool={part.tool}
              isExpanded={expandedTools.has(part.id)}
              onToggle={getToggle(part.id)}
            />
          )
        }

        if (part.tool.toolName === "browser") {
          return (
            <BrowserWidget
              key={part.id}
              tool={part.tool}
              isExpanded={expandedTools.has(part.id)}
              onToggle={getToggle(part.id)}
            />
          )
        }

        // Generic fallback: minimal row (InlineToolWidget's default variant).
        return (
          <InlineToolWidget
            key={part.id}
            tool={part.tool}
            isExpanded={expandedTools.has(part.id)}
            onToggle={getToggle(part.id)}
          />
        )
      }

      if (part.type === "image") {
        return (
          <ImageThumbnail
            key={part.id}
            url={resolveChatAttachmentUrl(part.url)}
            mediaType={part.mediaType}
            index={index}
          />
        )
      }

      if (part.type === "file") {
        return (
          <FileThumbnail
            key={part.id}
            url={resolveChatAttachmentUrl(part.url)}
            mediaType={part.mediaType}
            index={index}
          />
        )
      }

      return null
    }

    // Collapse rule: everything before the turn's last text block folds
    // under "Worked for X" once the turn is done. While streaming, the
    // work log renders flat (same as today) — the reference screenshots
    // show no header at all mid-stream, just the live one-line group
    // labels ticking as work happens; the collapse only settles once the
    // turn completes.
    const collapsedWorkLog = workLog.flatMap((part, index) =>
      isPinnedWorkPart(part) ? [] : [{ part, index }],
    )
    const pinnedWork = workLog.flatMap((part, index) =>
      isPinnedWorkPart(part) ? [{ part, index }] : [],
    )

    if (bare && !isStreaming) {
      return (
        <View className={cn("gap-y-1", className)}>
          {workLog.map((part, index) =>
            isGeneratedImagePart(part) ? null : renderPart(part, index),
          )}
        </View>
      )
    }

    return (
      <View className={cn("gap-y-1", className)}>
        {!isStreaming && collapsedWorkLog.length > 0 && (
          <WorkedForGroup
            startedAt={timing.startedAt}
            completedAt={timing.completedAt}
            fallbackLabel={fallbackWorkedLabel}
            isExpanded={expandedTools.has("worked-for")}
            onToggle={getToggle("worked-for")}
            hasBody
          >
            <View className="gap-y-1">
              {collapsedWorkLog.map(({ part, index }) =>
                renderPart(part, index),
              )}
            </View>
          </WorkedForGroup>
        )}
        {isStreaming &&
          workLog
            .slice(hiddenWork)
            .map((part, index) => renderPart(part, hiddenWork + index))}
        {!isStreaming &&
          pinnedWork.map(({ part, index }) => renderPart(part, index))}
        {finalSegment.map((part, index) =>
          renderPart(part, workLog.length + index),
        )}
        {showPlanningStatus && <PlanningStatusLine />}
      </View>
    )
  },
  (prev, next) =>
    prev.message === next.message &&
    prev.isStreaming === next.isStreaming &&
    prev.className === next.className &&
    prev.bare === next.bare,
)

export default AssistantContent
