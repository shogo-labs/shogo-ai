// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The moment the first screen has painted (SHO-705).
 *
 * A cold boot is a queue of fetches, and on a slow machine they all compete for
 * the same connection: billing, mail, machines, meetings, cloud workspaces and
 * invitations used to start in the first rounds, ahead of the message list a
 * person is actually waiting for. None of them belong to that screen, so they
 * wait for this signal instead — the first frame after the chat screen commits.
 * They still load on the same visit, just behind the screen.
 *
 * One way through, deliberately: the first `markFirstPaint()` wins, so a second
 * chat screen mounting (a channel switch) cannot re-open the queue.
 */
import { useEffect, useState } from 'react'

const listeners = new Set<() => void>()
let painted = false

/** True once the first screen has committed and painted a frame. */
export function hasPainted(): boolean {
  return painted
}

/** Runs `task` after first paint, or at once if it has already happened. */
export function afterFirstPaint(task: () => void): () => void {
  if (painted) {
    task()
    return () => {}
  }
  listeners.add(task)
  return () => {
    listeners.delete(task)
  }
}

/** Marks first paint and releases everything queued behind it. */
export function markFirstPaint(): void {
  if (painted) return
  painted = true
  const queued = [...listeners]
  listeners.clear()
  for (const task of queued) task()
}

/** React form of `afterFirstPaint`: false until the first screen has painted. */
export function useFirstPaint(): boolean {
  const [ready, setReady] = useState(painted)
  useEffect(() => {
    if (ready) return
    return afterFirstPaint(() => setReady(true))
  }, [ready])
  return ready
}
