// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * "Is this near the screen?" — the gate that keeps a long chat from loading
 * every image at once (SHO-620).
 *
 * A resumed chat mounts its whole turn window. Web has no viewport bound of its
 * own, so the loader used to start on images dozens of screens up, and the ones
 * the reader is actually looking at queued behind them. Attach `ref` to the
 * element that will paint the image and pass `visible` to the loader.
 *
 * Once visible, always visible: the observer disconnects, and scrolling back up
 * paints from the cache rather than reloading. On native the turn window is the
 * bound, so this is a no-op there, as it is anywhere `IntersectionObserver`
 * does not exist.
 *
 * The fallback timer is the safety valve: an observer that never reports (a
 * no-op stub, an element inside a collapsed container) must not leave a tile
 * blank forever, so after a couple of seconds the image is fetched anyway.
 */

import { useCallback, useEffect, useRef, useState } from "react"

/** One screen of slack either way, so an image is ready as it scrolls in. */
export const NEAR_VIEWPORT_MARGIN = "100%"

/** Longest an element may wait for a viewport answer before we load anyway. */
export const NEAR_VIEWPORT_FALLBACK_MS = 2_000

let fallbackMs = NEAR_VIEWPORT_FALLBACK_MS

/** Test seam: do not spend two real seconds waiting on the safety timer. */
export function configureNearViewport(options: { fallbackMs?: number }): void {
  if (options.fallbackMs !== undefined) fallbackMs = options.fallbackMs
}

export function resetNearViewport(): void {
  fallbackMs = NEAR_VIEWPORT_FALLBACK_MS
}

export interface ViewportGate {
  /** Attach to the element that paints the image. */
  ref: (node: unknown) => void
  /** True once the element has been near the screen (or always, off web). */
  visible: boolean
}

function observedNode(node: unknown): Element | null {
  // react-native-web forwards a ref to the DOM node; a native ref is an opaque
  // instance, which is not observable and needs no gate anyway.
  if (!node || typeof (node as Element).nodeType !== "number") return null
  return node as Element
}

export function useNearViewport(rootMargin: string = NEAR_VIEWPORT_MARGIN): ViewportGate {
  const [visible, setVisible] = useState(() => typeof IntersectionObserver === "undefined")
  const observerRef = useRef<IntersectionObserver | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const stop = useCallback(() => {
    observerRef.current?.disconnect()
    observerRef.current = null
    if (timerRef.current) clearTimeout(timerRef.current)
    timerRef.current = null
  }, [])

  useEffect(() => stop, [stop])

  const ref = useCallback(
    (node: unknown) => {
      stop()
      if (visible) return
      const element = observedNode(node)
      if (!element || typeof IntersectionObserver === "undefined") {
        setVisible(true)
        return
      }

      timerRef.current = setTimeout(() => {
        timerRef.current = null
        observerRef.current?.disconnect()
        observerRef.current = null
        setVisible(true)
      }, fallbackMs)

      const observer = new IntersectionObserver(
        (entries) => {
          if (!entries.some((entry) => entry.isIntersecting)) return
          stop()
          setVisible(true)
        },
        { rootMargin },
      )
      observer.observe(element)
      observerRef.current = observer
    },
    [fallbackMs, rootMargin, stop, visible],
  )

  return { ref, visible }
}
