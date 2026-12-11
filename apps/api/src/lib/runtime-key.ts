// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * The runtime-key convention, in one place.
 *
 * A runtime key names ONE runtime instance to the control plane: it is the
 * metal agent's `/assign` key, the API's URL-cache key and — since SHO-699 —
 * the value of `x-shogo-runtime-for` on every API→runtime call. A dev/preview
 * project is served by its anchored workspace runtime (`ws:proj:<anchor>`); a
 * workspace session runtime is `ws:<workspaceId>`; a LIVE published site has its
 * own `published:<projectId>` microVM so it never collides with the same
 * project's editing VM (different env, different snapshot).
 *
 * Trivial by design: separate from the warm-pool controller so the preview,
 * chat and file proxies can compute a key without loading Prisma.
 */

/** `ws:proj:<anchorProjectId>` for a project, `ws:<workspaceId>` for a workspace. */
export function workspaceRuntimeKey(workspaceId: string, anchorProjectId?: string): string {
  return anchorProjectId ? `ws:proj:${anchorProjectId}` : `ws:${workspaceId}`
}

/** The runtime that serves a project's dev/preview surface. */
export function projectRuntimeKey(projectId: string): string {
  return `ws:proj:${projectId}`
}

/** The runtime that serves a workspace session (no anchor). */
export function workspaceSessionRuntimeKey(workspaceId: string): string {
  return `ws:${workspaceId}`
}

/** A project's LIVE published site runtime. */
export function publishedRuntimeKey(projectId: string): string {
  return `published:${projectId}`
}
