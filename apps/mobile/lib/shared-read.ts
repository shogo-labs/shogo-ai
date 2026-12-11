// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Coalesce concurrent reads of a boot resource (SHO-705).
 *
 * Several independent hooks ask for the same thing while the app boots — the
 * conversation list from the sidebar and the channel directory, `/saved` from
 * the feed, the badge and the Later panel, `/chat-settings` from five mounts,
 * `/huddles` from the banner and the ringer. The SDK client only dedupes a GET
 * within 100 ms, and at 6× CPU + Slow 4G the mounts land seconds apart, so each
 * paid its own round trip.
 *
 * `sharedRead` shares one in-flight promise for the request's whole duration.
 * With a `ttlMs`, it also keeps the resolved answer for a short window so a
 * later mount in the same boot reuses it instead of asking again — a boot
 * bridge, not a source of truth: the live `*.changed` events keep the stores
 * fresh after that, and a mutation calls `invalidateSharedRead` when the answer
 * it depends on is no longer valid.
 */

interface ResolvedEntry {
  at: number
  value: unknown
}

const inflight = new Map<string, Promise<unknown>>()
const resolved = new Map<string, ResolvedEntry>()

export function sharedRead<T>(key: string, load: () => Promise<T>, ttlMs = 0): Promise<T> {
  if (ttlMs > 0) {
    const hit = resolved.get(key)
    if (hit && Date.now() - hit.at < ttlMs) return Promise.resolve(hit.value as T)
  }
  const running = inflight.get(key)
  if (running) return running as Promise<T>
  const promise = load()
    .then((value) => {
      if (ttlMs > 0) resolved.set(key, { at: Date.now(), value })
      return value
    })
    .finally(() => {
      if (inflight.get(key) === promise) inflight.delete(key)
    })
  inflight.set(key, promise)
  return promise
}

/** Forget one resource's answer (e.g. after a mutation it depended on). */
export function invalidateSharedRead(key: string): void {
  inflight.delete(key)
  resolved.delete(key)
}

/** Forget every resource under a prefix, e.g. all of one workspace's saves. */
export function invalidateSharedReadPrefix(prefix: string): void {
  for (const key of [...inflight.keys()]) if (key.startsWith(prefix)) inflight.delete(key)
  for (const key of [...resolved.keys()]) if (key.startsWith(prefix)) resolved.delete(key)
}

/** Tests only: drop every cached answer so one test cannot leak into the next. */
export function _resetSharedReadForTests(): void {
  inflight.clear()
  resolved.clear()
}
