// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { useCallback, useEffect, useState } from "react"
import { Platform, type ImageURISource } from "react-native"
import { authClient } from "./auth-client"
import { agentFetch } from "./agent-fetch"
import { createAgentImageSource as createCoreAgentImageSource } from "./agent-image-source-core"

/**
 * React Native Image does not use the native fetch cookie jar. Attach the
 * Better Auth session explicitly on iOS and Android while leaving web to its
 * normal credentialed request behavior.
 */
export function createAgentImageSource(
  uri: string,
  platform: string,
  cookie?: string | null,
): ImageURISource {
  return createCoreAgentImageSource(uri, platform, cookie)
}

export function getAgentImageSource(uri: string): ImageURISource {
  return createAgentImageSource(
    uri,
    Platform.OS,
    (authClient as any).getCookie?.(),
  )
}

/**
 * A workspace download URL is behind the session, so `<Image>` cannot fetch it
 * on its own: web `<img>` does not reliably send cross-origin cookies and
 * native Image implementations differ in `Cookie` header support. Those go
 * through the loader below; everything else (a `data:` URL, a capability URL
 * with its own signed token, a `blob:`) loads directly.
 */
export function needsAgentImageLoad(uri: string): boolean {
  return uri.includes("/agent/workspace/download/")
}

/**
 * Width a chat thumbnail asks the runtime for. 640 is the widest a chat image
 * ever paints (`CHAT_IMAGE_MAX_WIDTH`), so on a wide pane it is a one-to-one
 * replacement for the original — and a 10x cut for a 2048 px generated PNG.
 */
export const AGENT_THUMBNAIL_WIDTH = 640
export const MIN_THUMBNAIL_WIDTH = 64
export const MAX_THUMBNAIL_WIDTH = 1024

const HAS_WIDTH = /[?&]w=/

/**
 * `uri` asking the runtime for a small preview instead of the original.
 *
 * Only a workspace download URL is rewritten: an uploaded photo already points
 * at its own `.previews/` file, and a data/blob/capability URL has nothing to
 * resize. A URL that already carries `w=` is left alone.
 */
export function agentThumbnailUrl(
  uri: string | null | undefined,
  width: number = AGENT_THUMBNAIL_WIDTH,
): string | null {
  if (!uri) return null
  if (!needsAgentImageLoad(uri)) return uri
  if (uri.includes("/.previews/")) return uri
  if (HAS_WIDTH.test(uri)) return uri
  const w = Math.min(MAX_THUMBNAIL_WIDTH, Math.max(MIN_THUMBNAIL_WIDTH, Math.round(width)))
  return `${uri}${uri.includes("?") ? "&" : "?"}w=${w}`
}

/** How many decoded images nobody is painting stay in memory. */
export const MAX_CACHED_IMAGES = 40

/**
 * How many images may be in flight at once. A resumed chat mounts every photo
 * in the turn window at the same moment; without a cap they all compete for
 * the connection and the one at the bottom — the one the person is looking at
 * — finishes last.
 */
export const MAX_CONCURRENT_IMAGE_LOADS = 3

/** How long one attempt may take before it is retried. */
export const IMAGE_LOAD_TIMEOUT_MS = 30_000

/**
 * Delays before each attempt (the first is immediate). A waking host answers
 * 502/503/504, and a tunnel can drop the request outright; neither means the
 * image is gone (SHO-620).
 */
export const IMAGE_LOAD_RETRY_DELAYS_MS: readonly number[] = [0, 1_000, 3_000]

let retryDelaysMs: readonly number[] = IMAGE_LOAD_RETRY_DELAYS_MS
let loadTimeoutMs = IMAGE_LOAD_TIMEOUT_MS

/** Test seam: shorten the backoff and the per-attempt timeout. */
export function configureAgentImageRetries(options: {
  delaysMs?: readonly number[]
  timeoutMs?: number
}): void {
  if (options.delaysMs) retryDelaysMs = options.delaysMs
  if (options.timeoutMs) loadTimeoutMs = options.timeoutMs
}

export function resetAgentImageRetries(): void {
  retryDelaysMs = IMAGE_LOAD_RETRY_DELAYS_MS
  loadTimeoutMs = IMAGE_LOAD_TIMEOUT_MS
}

/** 408, 429 and 5xx are worth another attempt; 401/403/404 are answers. */
export function isRetryableImageStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500
}

class AgentImageLoadError extends Error {
  constructor(
    /** null for a network failure or a timeout, which is always retried. */
    readonly status: number | null,
    message: string,
  ) {
    super(message)
    this.name = "AgentImageLoadError"
  }
}

/** uri -> something `<Image>` can paint (`blob:` on web, `file://` on native). */
const resolved = new Map<string, string>()
/** uri -> the load already running for it, so two callers share one request. */
const inFlight = new Map<string, Promise<string | null>>()
/** Blob URLs we made, the only ones we may revoke. */
const ownedBlobs = new Set<string>()
/** Display URI -> mounted tiles painting it. An entry nobody holds may go. */
const holds = new Map<string, number>()
/** Invalidated while still on screen; revoked when its last tile releases it. */
const orphans = new Set<string>()

let activeLoads = 0
/**
 * Waiting loads, newest first. Mount order in a resumed chat runs oldest turn
 * to newest, so the last request queued is the photo nearest the bottom of the
 * screen — the one that has to appear first.
 */
const waiting: Array<() => void> = []

function revokeDisplayUri(displayUri: string): void {
  if (!displayUri.startsWith("blob:")) return
  if (!ownedBlobs.has(displayUri)) return
  ownedBlobs.delete(displayUri)
  try {
    URL.revokeObjectURL(displayUri)
  } catch {
    /* already revoked */
  }
}

function isHeld(displayUri: string): boolean {
  return (holds.get(displayUri) ?? 0) > 0
}

/**
 * A mounted tile is painting `displayUri`.
 *
 * This is what keeps the bottom of a long chat from going blank. Loads run
 * newest-first, so the images at the bottom enter the cache first and used to
 * be the first evicted — and revoking an object URL a tile still paints makes
 * that tile fail on its next render (SHO-620).
 */
export function holdAgentImage(displayUri: string): void {
  holds.set(displayUri, (holds.get(displayUri) ?? 0) + 1)
}

/**
 * The tile painting `displayUri` is gone. It is now ordinary cache: still
 * there for a remount, and evictable like anything else.
 */
export function releaseAgentImage(displayUri: string): void {
  const next = (holds.get(displayUri) ?? 0) - 1
  if (next > 0) {
    holds.set(displayUri, next)
    return
  }
  holds.delete(displayUri)
  if (orphans.delete(displayUri)) revokeDisplayUri(displayUri)
}

function cacheGet(uri: string): string | null {
  const hit = resolved.get(uri)
  if (!hit) return null
  // Re-insert so the map's own order is the LRU order.
  resolved.delete(uri)
  resolved.set(uri, hit)
  return hit
}

/** A cache hit a component does not paint yet (its first render). */
export function peekAgentImage(uri: string): string | null {
  return cacheGet(uri)
}

/** A cache hit that the caller will paint: hold it in the same tick. */
export function acquireAgentImage(uri: string): string | null {
  const hit = cacheGet(uri)
  if (hit) holdAgentImage(hit)
  return hit
}

/** How many cached images no mounted tile needs. The cap applies only to these. */
function unheldCount(): number {
  let count = 0
  for (const displayUri of resolved.values()) if (!isHeld(displayUri)) count += 1
  return count
}

/**
 * Drop the least recently used images nobody is painting.
 *
 * An entry a mounted tile still holds is skipped however old it is; the cap of
 * `MAX_CACHED_IMAGES` is about images nobody needs any more.
 */
function trimCache(): void {
  if (unheldCount() <= MAX_CACHED_IMAGES) return
  for (const [uri, displayUri] of resolved) {
    if (unheldCount() <= MAX_CACHED_IMAGES) return
    if (isHeld(displayUri)) continue
    resolved.delete(uri)
    revokeDisplayUri(displayUri)
  }
}

function cacheSet(uri: string, displayUri: string): void {
  const previous = resolved.get(uri)
  resolved.delete(uri)
  resolved.set(uri, displayUri)
  if (previous && previous !== displayUri) {
    // Still on screen? Then it cannot be revoked yet; do it on release.
    if (isHeld(previous)) orphans.add(previous)
    else revokeDisplayUri(previous)
  }
  trimCache()
}

/**
 * Forget `uri` because what it resolved to is broken — a revoked object URL,
 * an image evicted under a tile. A tile still painting it keeps it alive until
 * it unmounts, so this never blank-boxes an image somebody is looking at.
 */
export function invalidateAgentImage(uri: string): void {
  const displayUri = resolved.get(uri)
  if (!displayUri) return
  resolved.delete(uri)
  if (isHeld(displayUri)) orphans.add(displayUri)
  else revokeDisplayUri(displayUri)
}

/** Test seam: forget every cached image and pending load. */
export function resetAgentImageCache(): void {
  for (const displayUri of resolved.values()) revokeDisplayUri(displayUri)
  for (const displayUri of orphans) revokeDisplayUri(displayUri)
  for (const displayUri of ownedBlobs) {
    try {
      URL.revokeObjectURL(displayUri)
    } catch {
      /* already revoked */
    }
  }
  ownedBlobs.clear()
  resolved.clear()
  inFlight.clear()
  holds.clear()
  orphans.clear()
  waiting.length = 0
  activeLoads = 0
}

function acquireSlot(): Promise<void> {
  if (activeLoads < MAX_CONCURRENT_IMAGE_LOADS) {
    activeLoads += 1
    return Promise.resolve()
  }
  return new Promise<void>((resolve) => {
    waiting.push(() => {
      activeLoads += 1
      resolve()
    })
  })
}

function releaseSlot(): void {
  activeLoads = Math.max(0, activeLoads - 1)
  const next = waiting.pop()
  next?.()
}

/** Stable, filesystem-safe name for a URL, so a resume reuses the same file. */
export function imageCacheKey(uri: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < uri.length; index += 1) {
    hash ^= uri.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  const tail = uri.split(/[?#]/)[0].split("/").pop() || "image"
  const safeTail = tail.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-40)
  return `${hash.toString(16)}-${safeTail}`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** `agentFetch` with a deadline, so one stuck request cannot pin a slot. */
async function fetchImage(uri: string): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), loadTimeoutMs)
  try {
    return await agentFetch(uri, { signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

async function loadOnWeb(uri: string): Promise<string> {
  const response = await fetchImage(uri)
  if (!response.ok) {
    throw new AgentImageLoadError(response.status, `Image request failed (${response.status})`)
  }
  const blob = await response.blob()
  const objectUrl = URL.createObjectURL(blob)
  ownedBlobs.add(objectUrl)
  return objectUrl
}

async function loadOnNative(uri: string): Promise<string> {
  const { cacheDirectory, downloadAsync, getInfoAsync, makeDirectoryAsync } =
    await import("expo-file-system/legacy")
  if (!cacheDirectory) throw new AgentImageLoadError(null, "No cache directory")
  const dir = `${cacheDirectory}chat-images/`
  await makeDirectoryAsync(dir, { intermediates: true }).catch(() => {})
  const target = `${dir}${imageCacheKey(uri)}`
  // The disk cache is what makes a second resume free: the file is already
  // there, so nothing goes over the network.
  const existing = await getInfoAsync(target).catch(() => null)
  if (existing?.exists) return target
  const cookie = (authClient as any).getCookie?.()
  const result = await downloadAsync(
    uri,
    target,
    cookie ? { headers: { Cookie: cookie } } : undefined,
  )
  if (result.status !== 200) {
    throw new AgentImageLoadError(result.status, `Image request failed (${result.status})`)
  }
  return result.uri
}

function isRetryableFailure(error: unknown): boolean {
  if (error instanceof AgentImageLoadError) {
    return error.status === null ? true : isRetryableImageStatus(error.status)
  }
  // A fetch that never got an answer (DNS, a closed tunnel, an abort) is worth
  // another attempt; nothing else is.
  return true
}

/**
 * The display URI for `uri`, loading it once and caching the result.
 *
 * Concurrent callers for the same URL share one request, and at most
 * `MAX_CONCURRENT_IMAGE_LOADS` run at a time. A failure that could be a waking
 * host (timeout, network, 408/429/5xx) is retried with backoff, giving up its
 * concurrency slot while it waits. Resolves to null when the image cannot be
 * loaded, so the caller can decide what to show.
 */
export function loadAgentImage(uri: string): Promise<string | null> {
  const cached = cacheGet(uri)
  if (cached) return Promise.resolve(cached)
  const running = inFlight.get(uri)
  if (running) return running

  const load = (async (): Promise<string | null> => {
    const delays = retryDelaysMs
    for (let attempt = 0; attempt < delays.length; attempt += 1) {
      if (delays[attempt]! > 0) await sleep(delays[attempt]!)
      await acquireSlot()
      try {
        const displayUri = await loadOnce(uri)
        cacheSet(uri, displayUri)
        return displayUri
      } catch (error) {
        const last = attempt === delays.length - 1
        if (last || !isRetryableFailure(error)) return null
      } finally {
        releaseSlot()
      }
    }
    return null
  })()

  inFlight.set(uri, load)
  void load.then(
    () => inFlight.delete(uri),
    () => inFlight.delete(uri),
  )
  return load
}

function loadOnce(uri: string): Promise<string> {
  return Platform.OS === "web" ? loadOnWeb(uri) : loadOnNative(uri)
}

export interface AgentImageHandle {
  /** What `<Image source>` should paint; null while it loads. */
  source: ImageURISource | null
  /**
   * The load gave up. On web there is no raw-URL fallback — that request has
   * no session, so it fails too and leaves the tile stuck on "Unavailable".
   */
  failed: boolean
  /** Ask for the image again, e.g. from a tap on the placeholder. */
  retry: () => void
  /**
   * `<Image onError>` handler. Returns true when the hook is already retrying,
   * so the caller must not show "Unavailable" yet.
   */
  onImageError: () => boolean
}

function initialSource(uri: string | null): ImageURISource | null {
  if (!uri) return null
  if (!needsAgentImageLoad(uri)) return getAgentImageSource(uri)
  const cached = peekAgentImage(uri)
  return cached ? { uri: cached } : null
}

/**
 * The image `<Image>` should paint, with the retry behaviour a chat thumbnail
 * needs: a failed load is retried (with backoff) and a cached `blob:` that will
 * not paint is dropped and loaded once more before the caller shows
 * "Unavailable".
 *
 * `visible` gates the load on web: an image far up a long turn window never
 * queues, so the ones on screen paint first.
 */
export function useAgentImage(
  uri: string | null,
  options: { visible?: boolean } = {},
): AgentImageHandle {
  const visible = options.visible ?? true
  const [attempt, setAttempt] = useState(0)
  const [source, setSource] = useState<ImageURISource | null>(() => initialSource(uri))
  const [failed, setFailed] = useState(false)

  const retry = useCallback(() => {
    if (uri) invalidateAgentImage(uri)
    setFailed(false)
    setAttempt((value) => value + 1)
  }, [uri])

  const onImageError = useCallback(() => {
    if (!uri || attempt > 0) return false
    // One automatic retry: a `blob:` that will not paint is a dead object URL.
    invalidateAgentImage(uri)
    setFailed(false)
    setAttempt(1)
    return true
  }, [attempt, uri])

  useEffect(() => {
    let cancelled = false
    let held: string | null = null

    const cleanup = () => {
      if (!held) return
      releaseAgentImage(held)
      held = null
    }

    if (!uri) {
      setSource(null)
      setFailed(false)
      return cleanup
    }

    if (!needsAgentImageLoad(uri)) {
      setSource(getAgentImageSource(uri))
      setFailed(false)
      return cleanup
    }

    const cached = acquireAgentImage(uri)
    if (cached) {
      held = cached
      setSource({ uri: cached })
      setFailed(false)
      return cleanup
    }

    if (!visible) return cleanup

    setSource(null)
    setFailed(false)
    void loadAgentImage(uri).then((displayUri) => {
      if (cancelled) return
      if (!displayUri) {
        // Web has no fallback: the raw URL carries no session, so handing it
        // to `<img>` fails too and the tile stays "Unavailable" forever.
        if (Platform.OS === "web") setFailed(true)
        else setSource(getAgentImageSource(uri))
        return
      }
      holdAgentImage(displayUri)
      held = displayUri
      setSource({ uri: displayUri })
    })

    return () => {
      cancelled = true
      cleanup()
    }
  }, [attempt, uri, visible])

  return { source, failed, retry, onImageError }
}

/** The display source only — callers that have no retry UI of their own. */
export function useAgentImageSource(uri: string | null): ImageURISource | null {
  return useAgentImage(uri).source
}
