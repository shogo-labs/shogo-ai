// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Image or video inside rendered chat markdown (web). Renders inline DOM
 * elements because Streamdown places images inside paragraphs.
 */
import React, { Suspense, lazy, useState } from "react"
import {
  useMarkdownImage,
  useMarkdownMedia,
  useMarkdownVideoUrl,
  type MarkdownMediaTarget,
} from "./markdown-media"
import { useNearViewport } from "../../lib/near-viewport"

const ImagePreviewModal = lazy(() => import("./ImagePreviewModal").then((m) => ({ default: m.ImagePreviewModal })))

const MEDIA_CLASS = "my-1 block max-h-[420px] max-w-full rounded-md border border-border"

function Unavailable({ label, onRetry }: { label: string; onRetry?: () => void }) {
  if (!onRetry) {
    return (
      <span
        data-testid="chat-media-unavailable"
        className="inline-block rounded bg-muted px-2 py-1 text-sm text-muted-foreground"
      >
        Image unavailable: {label}
      </span>
    )
  }
  return (
    <button
      type="button"
      data-testid="chat-media-unavailable"
      onClick={onRetry}
      className="inline-block cursor-pointer rounded bg-muted px-2 py-1 text-sm text-muted-foreground underline"
    >
      Image unavailable: {label} — tap to retry
    </button>
  )
}

function Loading({ label }: { label: string }) {
  return (
    <span
      data-testid="chat-media-loading"
      aria-label={`Loading ${label}`}
      className="inline-block h-24 w-40 animate-pulse rounded-md bg-muted"
    />
  )
}

function MarkdownImage({ target }: { target: MarkdownMediaTarget }) {
  const gate = useNearViewport()
  const image = useMarkdownImage(target, { visible: gate.visible })
  const [failed, setFailed] = useState(false)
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
  return (
    <>
      {/* The gate needs an element that is always there, so the image can wait
          for the viewport instead of the wrapper waiting for the image. */}
      <span ref={gate.ref as any} className="inline-block">
        {uri ? (
          <img
            src={uri}
            alt={target.label}
            title={target.label}
            data-testid="chat-media-image"
            className={`${MEDIA_CLASS} cursor-zoom-in object-contain`}
            onError={() => {
              if (!image.onImageError()) setFailed(true)
            }}
            onClick={() => setOpen(true)}
          />
        ) : (
          <Loading label={target.label} />
        )}
      </span>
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

function MarkdownVideo({ target }: { target: MarkdownMediaTarget }) {
  const { url, failed } = useMarkdownVideoUrl(target)
  const [errored, setErrored] = useState(false)
  if (!target.url || failed || errored) return <Unavailable label={target.label} />
  if (!url) return <Loading label={target.label} />
  return (
    <video
      src={url}
      controls
      preload="metadata"
      title={target.label}
      aria-label={target.label}
      data-testid="chat-media-video"
      className={`${MEDIA_CLASS} bg-black`}
      onError={() => setErrored(true)}
    />
  )
}

export function MarkdownMedia({
  src,
  alt,
  agentUrl,
}: {
  src?: string | null
  alt?: string | null
  agentUrl?: string | null
}) {
  const target = useMarkdownMedia(src, alt, agentUrl)
  return target.kind === "video" ? <MarkdownVideo target={target} /> : <MarkdownImage target={target} />
}
