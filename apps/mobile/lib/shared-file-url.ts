// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Where the bytes of a `file://` share are read from.
 *
 * `share_file` on a desktop answers with a `file://` URL, which the app parks
 * in its own viewer (`parseLocalFileHref`). That viewer used to ask the **app's
 * own** API for the path (`/api/local-files`), so a link minted on another
 * machine — a Windows desktop's `file:///C:/…` opened on a Mac, or the reverse
 * — was always refused there: 403 "Path is outside the allowed folders", or
 * "File not found" (SHO-630).
 *
 * A file is on *this* machine only when the app is the desktop that owns the
 * workspace it was shared from. Everywhere else the bytes come from the host's
 * runtime, at `/agent/workspace/download/<absolute path>` — the route a cloud
 * share token already uses (SHO-526, SHO-625).
 *
 * Pure: the caller says whether it is the desktop shell and whether the
 * workspace is one that desktop merely relays to the cloud.
 */
import { agentProxyBase } from './agent-proxy-base'
import { buildAgentWorkspaceAbsoluteUrl } from './agent-workspace-url'
import { resolveChatAttachmentUrl } from './chat-attachment-url'
import { desktopLocalPath, type InAppFileKind } from './share-file-links'
import { routeUrl } from './workspace-route'

export interface SharedFileContext {
  /** The chat's runtime base (`ChatContext.agentUrl`), when the chat has one. */
  agentUrl?: string | null
  /** The workspace the file's chat or channel belongs to. */
  workspaceId?: string | null
  /** True inside the desktop shell (`window.shogoDesktop`). */
  desktop?: boolean
  /**
   * Desktop only: this workspace lives in the cloud and this desktop relays
   * its calls (`isCloudWorkspace`). A workspace this desktop hosts is a local
   * SQLite row, so it is not one of these.
   */
  cloudWorkspace?: boolean
  /** The API origin the app talks to. */
  apiUrl?: string | null
}

export interface SharedFileRoute {
  /** Absolute URL that serves the file — for a fetch, an `<img>` or a `<video>`. */
  url: string
  /** True when the bytes are on another machine, so this device cannot reveal them. */
  remote: boolean
}

/**
 * True when a `file://` share cannot be read from this device's disk.
 *
 * A phone or a browser has no route to a desktop's files at all; the desktop
 * shell reads its own disk only for the workspaces it hosts.
 */
export function sharedFileIsRemote(ctx: SharedFileContext): boolean {
  if (!ctx.desktop) return true
  return !!ctx.cloudWorkspace
}

/** The runtime base a remote workspace's files are fetched through. */
export function sharedFileAgentBase(ctx: SharedFileContext): string | null {
  const agent = ctx.agentUrl?.trim()
  if (agent) return agent.replace(/\/+$/, '')
  const apiUrl = (ctx.apiUrl ?? '').replace(/\/+$/, '')
  if (!apiUrl) return null
  // A chat's own runtime is always preferred above: it is the one base that
  // already knows whether this chat lives in a project or in the workspace
  // (`ChatPanel` resolves the same choice). Without a chat — team chat's files
  // pane — the workspace's proxy is the only base there is.
  return agentProxyBase({ workspaceId: ctx.workspaceId, apiUrl })
}

/**
 * Where to read a shared file from, or null when the target is not a
 * `file://` share (a share token or a stored attachment resolves elsewhere).
 *
 * A `remote: false` answer is a file on this machine: its URL is this app's own
 * `/api/local-files`, and Finder/Explorer can reveal it.
 */
export function sharedFileRoute(
  target: { kind?: InAppFileKind | null; href: string; path?: string | null },
  ctx: SharedFileContext,
): SharedFileRoute | null {
  if (target.kind !== 'local') return null
  const path = desktopLocalPath(target)
  if (!path) return null

  if (!sharedFileIsRemote(ctx)) {
    return { url: resolveChatAttachmentUrl(target.href), remote: false }
  }

  const base = sharedFileAgentBase(ctx)
  if (!base) return null
  const url = buildAgentWorkspaceAbsoluteUrl(base, path)
  // A media element skips the global fetch router: on the desktop it would ask
  // this machine's API for `/api/workspaces/<id>/agent-proxy`, which only the
  // `/api/cloud/<id>` relay knows how to reach (SHO-630).
  const apiUrl = (ctx.apiUrl ?? '').replace(/\/+$/, '')
  return { url: ctx.desktop && apiUrl ? routeUrl(url, apiUrl) : url, remote: true }
}
