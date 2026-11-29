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
 * `/agent/workspace/download/` before resolving, so a POSIX absolute path is
 * passed with a **doubled** separator (`.…/download//Users/me/x.png`) — that is
 * what the cloud's own share route builds for an absolute path, and what keeps
 * the leading `/` that makes it absolute (SHO-625).
 *
 * A Windows path carries its own anchor — `C:/Users/…` is absolute without a
 * leading separator, and a doubled one would turn it into a UNC-ish `\\C:\\…`
 * that no runtime can resolve — so a drive path is passed through as it is
 * (`…/download/C%3A/Users/…`) (SHO-630).
 */
export function buildAgentWorkspaceAbsoluteUrl(agentUrl: string, absolutePath: string): string {
  const normalised = absolutePath.replace(/\\/g, '/')
  const encoded = normalised
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
  const drive = /^[A-Za-z]:\//.test(normalised)
  const route = drive || encoded.startsWith('/') ? encoded : `/${encoded}`
  return `${agentUrl.replace(/\/+$/, '')}/agent/workspace/download/${route}`
}
