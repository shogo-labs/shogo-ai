// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Image or video inside rendered chat markdown (iOS / Android).
 */
import React, { Suspense, lazy, useState } from "react"
import { Image, Pressable, Text, View } from "react-native"
import { PlayCircle } from "lucide-react-native"
import { useMarkdownImage, useMarkdownMedia, type MarkdownMediaTarget } from "./markdown-media"
import { Spinner } from '@/components/ui/spinner'

const ImagePreviewModal = lazy(() => import("./ImagePreviewModal").then((m) => ({ default: m.ImagePreviewModal })))
const VideoPreviewModal = lazy(() => import("./VideoPreviewModal").then((m) => ({ default: m.VideoPreviewModal })))

function Unavailable({ label, onRetry }: { label: string; onRetry?: () => void }) {
  const content = (
    <View testID="chat-media-unavailable" className="my-1 self-start rounded bg-muted px-2 py-1">
      <Text className="text-sm text-muted-foreground">
        Image unavailable: {label}
        {onRetry ? " — tap to retry" : ""}
      </Text>
    </View>
  )
  if (!onRetry) return content
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={`Retry image ${label}`} onPress={onRetry}>
      {content}
    </Pressable>
  )
}

function MarkdownImage({ target }: { target: MarkdownMediaTarget }) {
  const image = useMarkdownImage(target)
  const [failed, setFailed] = useState(false)
  const [aspectRatio, setAspectRatio] = useState(4 / 3)
  const [open, setOpen] = useState(false)
  const uri = image.source?.uri ?? null
  if (!target.url || failed || image.failed) {
    return (
      <Unavailable
        label={target.label}
        onRetry={
          target.url
            ? () => {
                setFailed(false)
                image.retry()
              }
            : undefined
        }
      />
    )
  }
  if (!uri) {
    return (
      <View className="my-1 h-24 w-40 items-center justify-center rounded-md bg-muted">
        <Spinner size="small" />
      </View>
    )
  }
  return (
    <>
      <Pressable
        accessibilityRole="imagebutton"
        accessibilityLabel={target.label}
        onPress={() => setOpen(true)}
        className="my-1 w-full max-w-[420px] overflow-hidden rounded-md border border-border"
      >
        <Image
          testID="chat-media-image"
          source={{ uri }}
          resizeMode="contain"
          style={{ width: "100%", aspectRatio }}
          onLoad={(event) => {
            const { width, height } = event.nativeEvent.source ?? {}
            if (width && height) setAspectRatio(width / height)
          }}
          onError={() => {
            if (!image.onImageError()) setFailed(true)
          }}
        />
      </Pressable>
      {open ? (
        <Suspense fallback={null}>
          <ImagePreviewModal
            visible
            onClose={() => setOpen(false)}
            // The viewer asks for the original: the thumbnail is a 640 px JPEG.
            url={target.url}
            title={target.label}
            alt={target.label}
          />
        </Suspense>
      ) : null}
    </>
  )
}

/** Stored videos play in the app's own viewer, like images. */
function MarkdownVideo({ target }: { target: MarkdownMediaTarget }) {
  const url = target.url
  const [open, setOpen] = useState(false)
  if (!url || target.fromWorkspace) return <Unavailable label={target.label} />
  return (
    <>
      <Pressable
        testID="chat-media-video"
        accessibilityRole="button"
        accessibilityLabel={`Play ${target.label}`}
        onPress={() => setOpen(true)}
        className="my-1 flex-row items-center gap-2 self-start rounded-md border border-border bg-muted px-3 py-2"
      >
        <PlayCircle size={18} className="text-foreground" />
        <Text className="text-sm text-foreground" numberOfLines={1}>{target.label}</Text>
      </Pressable>
      {open ? (
        <Suspense fallback={null}>
          <VideoPreviewModal visible onClose={() => setOpen(false)} url={url} title={target.label} />
        </Suspense>
      ) : null}
    </>
  )
}

export function MarkdownMediaNative({ src, alt, agentUrl }: { src: string; alt?: string; agentUrl?: string | null }) {
  const target = useMarkdownMedia(src, alt, agentUrl)
  return target.kind === "video" ? <MarkdownVideo target={target} /> : <MarkdownImage target={target} />
}
