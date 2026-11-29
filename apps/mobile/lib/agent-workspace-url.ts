// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Build a URL for a file served by an agent workspace proxy.
 *
 * Workspace paths use `/` as their separator, but each individual path
 * segment still needs encoding so names containing spaces, `#`, or `?` don't
 * change the request URL.
 */
export function buildAgentWorkspaceUrl(agentUrl: string, path: string): string {
  const encodedPath = path
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${agentUrl.replace(/\/+$/, "")}/agent/workspace/download/${encodedPath}`;
}

/**
 * Build a URL for a file addressed by its **absolute** path on the machine that
 * owns the workspace.
 *
 * `/agent/workspace/download/*` hands the rest of the URL to `resolveWithinRoot`,
 * which accepts an absolute path that is inside its root. The route strips
 * `/agent/workspace/download/` before resolving, so an absolute path is passed
 * with a **doubled** separator (`.…/download//Users/me/x.png`) — that is what the
 * cloud's own share route builds for an absolute path, and what keeps the
 * leading `/` that makes it absolute (SHO-625).
 */
export function buildAgentWorkspaceAbsoluteUrl(agentUrl: string, absolutePath: string): string {
  const encoded = absolutePath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const route = encoded.startsWith("/") ? encoded : `/${encoded}`;
  return `${agentUrl.replace(/\/+$/, "")}/agent/workspace/download/${route}`;
}
