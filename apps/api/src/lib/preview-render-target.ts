// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

import { TtlCache } from './ttl-cache'

/**
 * Where the preview render proxy sends a project's request, cached briefly.
 *
 * A published app polled every few seconds re-ran the project lookup, the
 * home-region pin and the runtime resolve — about 11 queries — on every request
 * before proxying (PERF-22: one app at 15k calls/day). The target is only
 * stored after all three succeed, and the proxy drops it as soon as the target
 * stops answering, so a moved or drained runtime is re-resolved on the next
 * request. The cost of a hit is a later ban or region move taking up to the TTL
 * to apply to an app that is already being served.
 */
export type RenderTargetOutcome<R> =
  | { kind: 'target'; url: string }
  | { kind: 'response'; response: R }

export interface RenderTargetDeps<R> {
  projectExists: (projectId: string) => Promise<boolean>
  isKubernetes: () => boolean
  resolveUrl: (projectId: string) => Promise<string>
  notFound: () => R
  notSupportedLocally: () => R
  starting: (err: unknown, projectId: string) => R
}

export function createRenderTargetResolver<R>(
  deps: RenderTargetDeps<R>,
  opts: { ttlMs?: number; now?: () => number } = {},
) {
  const cache = new TtlCache<string>(opts.ttlMs ?? 15_000, 5_000, opts.now)

  return {
    /**
     * `pin` answers for the current request: a response when the project's home
     * is another region, else null. It runs only on a miss, because a cached
     * target was already pinned to this region when it was stored.
     */
    async resolve(projectId: string, pin: () => Promise<R | null>): Promise<RenderTargetOutcome<R>> {
      const cached = cache.get(projectId)
      if (cached) return { kind: 'target', url: cached }

      if (!(await deps.projectExists(projectId))) return { kind: 'response', response: deps.notFound() }
      if (!deps.isKubernetes()) return { kind: 'response', response: deps.notSupportedLocally() }

      const pinned = await pin()
      if (pinned) return { kind: 'response', response: pinned }

      let url: string
      try {
        url = await deps.resolveUrl(projectId)
      } catch (err) {
        return { kind: 'response', response: deps.starting(err, projectId) }
      }
      cache.set(projectId, url)
      return { kind: 'target', url }
    },

    /** The target stopped answering (fetch threw, or 502–504): re-resolve next time. */
    invalidate(projectId: string): void {
      cache.delete(projectId)
    },
  }
}
