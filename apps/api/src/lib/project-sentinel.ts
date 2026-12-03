// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Sentinel `projectId` values that never correspond to a real `Project` row.
 *
 * A proxy token's `projectId` is usually a real project id, but three
 * placeholders mean "there is no single project here":
 * - `'api-key'` — workspace-scoped Shogo API key auth (no single project).
 * - `'system'` — the API server's own internal proxy token.
 * - `'workspace'` — a workspace runtime with zero attached projects (e.g. a
 *   brand-new personal companion); see build-workspace-env.ts's fallback
 *   AI_PROXY_TOKEN mint.
 *
 * `ws_<workspaceId>` is a fourth, synthetic id: tools-proxy mints it for a
 * `shogo_sk_`-authenticated caller (see its `requireProxyAuth`).
 *
 * Every billing/attribution write must treat all of them the same way: fall
 * back to workspace-level attribution instead of a Project FK. Writing the
 * sentinel itself is a Postgres FK violation (`*_projectId_fkey`), not a
 * failed lookup, so a path that misses this check loses its row entirely —
 * which is how SHO-679 broke every workspace-chat GPT-Live session.
 *
 * One definition, imported everywhere: `routes/ai-proxy.ts`,
 * `routes/tools-proxy.ts` and `lib/live-session-meter.ts` all use it, so a new
 * placeholder only ever has to be added here.
 */
export const NON_PROJECT_SENTINELS = ['api-key', 'system', 'workspace'] as const

/** Synthetic project ids (`ws_<workspaceId>`) carry a workspace, never a Project. */
export const WORKSPACE_KEY_PROJECT_PREFIX = 'ws_'

export function isNonProjectSentinel(projectId: string | undefined | null): boolean {
  if (!projectId) return false
  return (
    (NON_PROJECT_SENTINELS as readonly string[]).includes(projectId) ||
    projectId.startsWith(WORKSPACE_KEY_PROJECT_PREFIX)
  )
}
