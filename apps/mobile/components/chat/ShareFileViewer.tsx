// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * In-app viewer for a file the API serves: a `share_file` link or a stored
 * chat attachment. One body, three hosts:
 *
 *   - `ShareFilePane`  the conversation's side pane (wide screens)
 *   - `ShareFileSheet` a modal (narrow screens, and everywhere without a pane)
 *
 * Nothing here navigates. The bytes come back through the app's own fetch, so
 * a dead link shows the API's `code` in words instead of raw JSON in a tab,
 * and the download action hands the link to the platform's downloader (or, for
 * text, saves the blob it already has) instead of re-opening the URL.
 */

import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Image,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  Text,
  useWindowDimensions,
  View,
} from "react-native"
import { Download, FolderOpen, ExternalLink, RotateCcw, X } from "lucide-react-native"
import { downloadAttachment } from "../../lib/attachment-download"
import { resolveChatAttachmentUrl } from "../../lib/chat-attachment-url"
import { getDesktopBridge } from "../../lib/desktop-bridge"
import { shareFileErrorFromBody, shareFileErrorText, type InAppFileRef } from "../../lib/share-file-links"
import { useResolvedTheme } from "../../contexts/theme"
import { FileContentView, viewerPathKey } from "../files/FileContentView"
import { blobMimeType, fileViewKind, type FileViewKind } from "../files/file-view-kind"
import { FileTypeIcon } from "./FileTypeIcon"
import { GlassButton } from "../team-chat/FloatingChrome"
import { PhoneScreenHeader, usePhoneScreenHeaderInset } from "../layout/PhoneScreenHeader"
import { Spinner } from '@/components/ui/spinner'

export type ShareFileTarget = Pick<InAppFileRef, "href" | "name"> &
  Partial<Pick<InAppFileRef, "kind" | "path">>

type ViewerState =
  | { status: "loading" }
  | { status: "error"; code: string | null; text: string }
  | {
      status: "ready"
      /** What the shared view renders — decided once, from the name and the response type. */
      kind: FileViewKind
      /** Decoded body for text-ish files. */
      text?: string
      /** Object URL for the IDE previews. */
      url?: string
      mime: string
      size: number
      /** Web only: the blob to save on a download click. */
      objectUrl: string | null
    }

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return ""
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export interface ShareFileViewProps {
  target: ShareFileTarget
  onClose?: () => void
  /** True inside the conversation's side pane, where the pane draws its own edges. */
  embedded?: boolean
  className?: string
  /** Phone: a full-screen file sits under the DM's floating glass header. */
  floating?: boolean
}

export function ShareFileView({ target, onClose, embedded = false, className, floating = false }: ShareFileViewProps) {
  const header = usePhoneScreenHeaderInset()
  const [state, setState] = useState<ViewerState>({ status: "loading" })
  const [reloadKey, setReloadKey] = useState(0)
  const [saveError, setSaveError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  const source = useMemo(() => resolveChatAttachmentUrl(target.href), [target.href])
  const isDark = useResolvedTheme() === "dark"
  // A local share is a file on this machine: the desktop can show it in
  // Finder or hand it to the OS's default app. Nothing to reveal on web/native.
  const desktop = Platform.OS === "web" ? getDesktopBridge() : null
  const localPath = target.kind === "local" ? target.path ?? null : null
  const canReveal = !!localPath && !!desktop?.revealPath
  const canOpenExternally = !!localPath && !!desktop?.openPath

  useEffect(() => {
    let cancelled = false
    let objectUrl: string | null = null
    setState({ status: "loading" })
    setSaveError(null)

    const load = async () => {
      try {
        // A video or an audio file is streamed, never buffered: 300 MB of mp4
        // must not download before the first frame. On native a picture or a PDF
        // is shown by its URL too, never buffered, so a 300 MB PDF is not
        // downloaded to read page one (SHO-388). One one-byte range probe keeps
        // the error UX — a dead link still shows the API's `code` — and tells us
        // the size and type; the element then fetches what it needs itself,
        // seeks included.
        const namedKind = fileViewKind(target.name, null)
        const streamsInPlace = namedKind === "video" || namedKind === "audio"
        // Nothing here renders a zip, a dmg or an exe: the body would be read
        // only to be thrown away, and a 50 MB archive must not sit in the JS
        // heap for a pane that shows a name and a Download button (SHO-626).
        const noPreview = namedKind === "binary"
        // Native never needs the bytes of anything but text: the blob below was
        // only read for its size, and a 100 MB download buffered into the JS
        // heap is the Android OOM / iOS watchdog kill (Sentry
        // SHOGO-ANDROID-1K…1R, SHOGO-IOS-2).
        const nativeDocument =
          Platform.OS !== "web" && namedKind !== "text" && namedKind !== "markdown"
        // Office files are never buffered here: the viewer buffers them itself,
        // under its own size cap, so a 300 MB file is refused before it lands
        // in memory (SHO-426 slides, SHO-467 documents).
        const deck = namedKind === "slides" || namedKind === "document"
        // A local share is a file on this disk: Show in Finder and Open act on
        // the real thing, so the viewer reads nothing at all for a file it
        // cannot render (SHO-626).
        if (noPreview && target.kind === "local") {
          setState({
            status: "ready",
            kind: namedKind,
            mime: blobMimeType(target.name, null),
            size: 0,
            objectUrl: null,
          })
          return
        }
        if (streamsInPlace || nativeDocument || deck || noPreview) {
          const probe = await fetch(source, {
            credentials: "include",
            headers: { Range: "bytes=0-0" },
          })
          if (cancelled) return
          if (!probe.ok) {
            const body = await probe.json().catch(() => null)
            const { code, message } = shareFileErrorFromBody(body)
            setState({
              status: "error",
              code: code ?? `http_${probe.status}`,
              text: shareFileErrorText(code, message),
            })
            return
          }
          // Cancel whatever body came back: a server that ignores `Range`
          // sends the whole file, and we do not want it.
          void probe.body?.cancel().catch(() => {})
          const total = Number(/\/(\d+)$/.exec(probe.headers.get("content-range") ?? "")?.[1] ?? NaN)
          setState({
            status: "ready",
            kind: namedKind,
            // A file with no preview has no URL to point a renderer at; the
            // header's Download is its action.
            url: noPreview && Platform.OS === "web" ? undefined : source,
            mime: blobMimeType(target.name, probe.headers.get("content-type")),
            size: Number.isFinite(total) ? total : 0,
            objectUrl: null,
          })
          return
        }

        const response = await fetch(source, { credentials: "include" })
        if (!response.ok) {
          const body = await response.json().catch(() => null)
          const { code, message } = shareFileErrorFromBody(body)
          if (cancelled) return
          setState({
            status: "error",
            code: code ?? `http_${response.status}`,
            text: shareFileErrorText(code, message),
          })
          return
        }

        const mime = response.headers.get("content-type") || "application/octet-stream"
        const blob = await response.blob().catch(() => null)
        if (cancelled) return
        const size = blob?.size ?? 0
        // The name decides the kind first: an `.mp4` the desktop route (or a
        // storage bucket) labels `application/octet-stream` still plays.
        const kind = fileViewKind(target.name, mime)

        if (blob && (kind === "text" || kind === "markdown")) {
          const text = await blob.text()
          if (cancelled) return
          setState({ status: "ready", kind, text, mime, size, objectUrl: null })
          return
        }

        if (Platform.OS === "web" && blob) {
          const createObjectURL = (globalThis as any).URL?.createObjectURL as
            | ((value: Blob) => string)
            | undefined
          if (typeof createObjectURL === "function") {
            // Stamp the real type on the blob: the browser cannot pick a
            // media decoder from `application/octet-stream`.
            const type = blobMimeType(target.name, mime)
            objectUrl = createObjectURL.call(URL, blob.type === type ? blob : new Blob([blob], { type }))
          }
          setState({
            status: "ready",
            kind,
            url: kind === "binary" ? undefined : objectUrl ?? undefined,
            mime: blobMimeType(target.name, mime),
            size,
            objectUrl,
          })
          return
        }

        setState({ status: "ready", kind, mime, size, objectUrl: null })
      } catch (error: any) {
        if (cancelled) return
        setState({ status: "error", code: null, text: error?.message || "Could not open this file" })
      }
    }

    void load()
    return () => {
      cancelled = true
      if (objectUrl) {
        const revoke = (globalThis as any).URL?.revokeObjectURL as ((value: string) => void) | undefined
        if (typeof revoke === "function") revoke.call(URL, objectUrl)
      }
    }
  }, [source, target.name, reloadKey])

  const save = useCallback(async () => {
    if (state.status !== "ready" || saving) return
    setSaving(true)
    setSaveError(null)
    try {
      // A streamed video or audio file has no body in hand: the link is the
      // download, and the browser/OS fetches it once.
      if (state.objectUrl == null && state.text === undefined) {
        await downloadAttachment(source, target.name)
        return
      }
      if (Platform.OS === "web") {
        if (typeof document === "undefined") return
        const href =
          state.objectUrl ?? (state.text !== undefined
            ? URL.createObjectURL(new Blob([state.text], { type: state.mime }))
            : null)
        if (!href) throw new Error("Nothing to download")
        const anchor = document.createElement("a")
        anchor.href = href
        anchor.download = target.name
        anchor.rel = "noopener"
        document.body.appendChild(anchor)
        anchor.click()
        document.body.removeChild(anchor)
        if (!state.objectUrl) setTimeout(() => URL.revokeObjectURL(href), 4000)
        return
      }
      // Native has no blob URL: the shared saver writes the bytes into app
      // storage and presents the OS share sheet.
      await downloadAttachment(source, target.name)
    } catch (error: any) {
      setSaveError(error?.message || "Download failed")
    } finally {
      setSaving(false)
    }
  }, [saving, source, state, target.name])

  const reveal = useCallback(async () => {
    if (!localPath || !desktop?.revealPath) return
    setSaveError(null)
    const result = await desktop.revealPath(localPath)
    if (!result.ok) {
      setSaveError(
        result.error === "path_not_allowed"
          ? "That file is outside your Shogo folders"
          : result.error || "Could not show the file",
      )
    }
  }, [desktop, localPath])

  const openExternally = useCallback(async () => {
    if (!localPath || !desktop?.openPath) return
    setSaveError(null)
    const result = await desktop.openPath(localPath)
    if (!result.ok) {
      setSaveError(
        result.error === "path_not_allowed"
          ? "That file is outside your Shogo folders"
          : result.error || "Could not open the file",
      )
    }
  }, [desktop, localPath])

  const subtitle =
    state.status === "ready" ? formatSize(state.size) : state.status === "error" ? "" : "Loading…"

  return (
    <View
      className={`flex-1 bg-background${embedded ? "" : " rounded-lg border border-border"}${
        className ? ` ${className}` : ""
      }`}
      testID="share-file-view"
    >
      {floating ? (
        <PhoneScreenHeader
          title={target.name}
          subtitle={subtitle}
          closeLabel="Close file"
          closeTestID="share-file-close"
          onClose={onClose}
          onLayout={header.onLayout}
          actions={
            state.status === "ready" ? (
              <GlassButton label={`Download ${target.name}`} onPress={() => void save()}>
                <Download size={20} className="text-foreground" />
              </GlassButton>
            ) : null
          }
        />
      ) : (
      <View className="flex-row items-center gap-2 border-b border-border px-3 py-2">
        <FileTypeIcon path={target.name} size={16} />
        <View className="min-w-0 flex-1">
          <Text className="text-xs font-medium text-foreground" numberOfLines={1}>
            {target.name}
          </Text>
          {subtitle ? (
            <Text className="text-[10px] text-muted-foreground" numberOfLines={1}>
              {subtitle}
            </Text>
          ) : null}
        </View>
        {canReveal ? (
          <Pressable
            onPress={reveal}
            accessibilityRole="button"
            accessibilityLabel={`Show ${target.name} in Finder`}
            testID="share-file-reveal"
            className="flex-row items-center gap-1 rounded-md px-2 py-1 hover:bg-muted active:opacity-70"
          >
            <FolderOpen size={14} className="text-muted-foreground" />
            <Text className="text-[11px] text-muted-foreground">
              {desktop?.platform === "win32" ? "Show in Explorer" : "Show in Finder"}
            </Text>
          </Pressable>
        ) : null}
        {canOpenExternally ? (
          <Pressable
            onPress={openExternally}
            accessibilityRole="button"
            accessibilityLabel={`Open ${target.name} in its default app`}
            testID="share-file-open-external"
            className="flex-row items-center gap-1 rounded-md px-2 py-1 hover:bg-muted active:opacity-70"
          >
            <ExternalLink size={14} className="text-muted-foreground" />
            <Text className="text-[11px] text-muted-foreground">Open</Text>
          </Pressable>
        ) : null}
        {state.status === "ready" ? (
          <Pressable
            onPress={save}
            disabled={saving}
            accessibilityRole="button"
            accessibilityLabel={`Download ${target.name}`}
            testID="share-file-download"
            className="flex-row items-center gap-1 rounded-md px-2 py-1 hover:bg-muted active:opacity-70"
          >
            {saving ? <Spinner size="small" /> : <Download size={14} className="text-muted-foreground" />}
            <Text className="text-[11px] text-muted-foreground">Download</Text>
          </Pressable>
        ) : null}
        {onClose ? (
          <Pressable
            onPress={onClose}
            accessibilityRole="button"
            accessibilityLabel="Close file"
            testID="share-file-close"
            className="rounded-md p-1 hover:bg-muted active:opacity-70"
          >
            <X size={14} className="text-muted-foreground" />
          </Pressable>
        ) : null}
      </View>
      )}

      <View className="min-h-0 flex-1" style={floating ? { paddingTop: header.height } : undefined}>
      {saveError ? (
        <Text className="px-3 pt-2 text-[11px] text-destructive">{saveError}</Text>
      ) : null}

      {state.status === "loading" ? (
        <View className="flex-1 items-center justify-center py-8">
          <Spinner />
        </View>
      ) : null}

      {state.status === "error" ? (
        <View className="flex-1 items-center justify-center gap-2 px-6 py-8">
          <Text className="text-center text-sm text-foreground" testID="share-file-error">
            {state.text}
          </Text>
          {state.code ? (
            <Text className="text-center text-[10px] text-muted-foreground">{state.code}</Text>
          ) : null}
          <Pressable
            onPress={() => setReloadKey((key) => key + 1)}
            accessibilityRole="button"
            accessibilityLabel="Retry"
            testID="share-file-retry"
            className="mt-1 flex-row items-center gap-1 rounded-md border border-border px-2 py-1 hover:bg-muted active:opacity-70"
          >
            <RotateCcw size={12} className="text-muted-foreground" />
            <Text className="text-[11px] text-foreground">Retry</Text>
          </Pressable>
        </View>
      ) : null}

      {state.status === "ready" ? (
        <View className="min-h-0 flex-1">
          <FileContentView
            kind={state.kind}
            name={target.name}
            path={target.path ?? target.name}
            url={state.url}
            text={state.text}
            nativeImage={
              Platform.OS !== "web" && state.kind === "image" && state.url ? (
                <NativeImagePreview url={state.url} name={target.name} />
              ) : undefined
            }
            readOnly
            themeMode={isDark ? "dark" : "light"}
            pathKey={viewerPathKey(target.href)}
            testID="share-file-content"
          />
        </View>
      ) : null}
      </View>
    </View>
  )
}

/**
 * A picture on a phone, at the size the viewer gives it: fit on Android, and
 * pinch-to-zoom on iOS (which honours `maximumZoomScale` inside a ScrollView).
 * Black behind it, the way every photo viewer does it.
 */
function NativeImagePreview({ url, name }: { url: string; name: string }) {
  const window = useWindowDimensions()
  const [size, setSize] = useState<{ width: number; height: number } | null>(null)
  // The pane's size arrives on the first layout; until then the picture gets
  // the window, so it is on screen at once instead of after a blank frame.
  const frame = size ?? {
    width: Math.max(1, window.width - 24),
    height: Math.max(1, Math.round(window.height * 0.6)),
  }
  return (
    <View
      className="flex-1 bg-black"
      testID="file-view-image"
      onLayout={(event) => {
        const { width, height } = event.nativeEvent.layout
        if (width > 0 && height > 0) setSize({ width, height })
      }}
    >
      <ScrollView
        className="flex-1"
        contentContainerStyle={{ flexGrow: 1, alignItems: "center", justifyContent: "center" }}
        maximumZoomScale={4}
        minimumZoomScale={1}
        centerContent
      >
        <Image
          source={{ uri: url }}
          style={frame}
          resizeMode="contain"
          accessibilityRole="image"
          accessibilityLabel={name}
        />
      </ScrollView>
    </View>
  )
}

/** The same view in a centered modal, for screens with no side pane. */
export function ShareFileSheet({
  target,
  onClose,
}: {
  target: ShareFileTarget | null
  onClose: () => void
}) {
  return (
    <Modal visible={!!target} transparent animationType="fade" onRequestClose={onClose}>
      <View className="flex-1 items-center justify-center bg-black/40 p-4">
        <Pressable className="absolute inset-0" onPress={onClose} accessibilityLabel="Close file" />
        <View className="h-[70%] w-full max-w-[720px] overflow-hidden rounded-lg bg-background">
          {target ? <ShareFileView key={target.href} target={target} onClose={onClose} /> : null}
        </View>
      </View>
    </Modal>
  )
}

export default ShareFileView
