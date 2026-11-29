// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The one way a chat surface learns where a `file://` share is read from.
 *
 * Every caller — the markdown chip, an inline preview card, the file widget,
 * the viewer, team chat's files pane — asks this hook instead of deciding for
 * itself, so the "is it on this machine?" rule cannot drift between them
 * (SHO-630).
 */
import { useMemo } from 'react'
import { API_URL } from '../../lib/api-url'
import { isLocalMode } from '../../lib/local-mode'
import type { InAppFileKind } from '../../lib/share-file-links'
import {
  sharedFileRoute,
  type SharedFileContext,
  type SharedFileRoute,
} from '../../lib/shared-file-url'
import { getActiveWorkspaceId } from '../../lib/workspace-store'
import { isCloudWorkspace } from '../../lib/workspace-route'
import { useChatContextSafe } from './ChatContext'

/** A target as the chat renders it; enough to resolve its bytes. */
export interface SharedFileLike {
  kind?: InAppFileKind | null
  href: string
  path?: string | null
}

export interface SharedFileOverrides {
  agentUrl?: string | null
  workspaceId?: string | null
}

/**
 * The context a shared file in this chat resolves against: the chat's own
 * runtime when it has one, else its workspace's runtime.
 */
export function useSharedFileContext(overrides: SharedFileOverrides = {}): SharedFileContext {
  const chat = useChatContextSafe()
  const workspaceId = overrides.workspaceId ?? chat?.workspaceId ?? getActiveWorkspaceId() ?? null
  const agentUrl = overrides.agentUrl ?? chat?.agentUrl ?? null
  return {
    agentUrl,
    workspaceId,
    // A local-mode build reads a `file://` share from its own disk; a hosted
    // one never can (SHO-492, SHO-630). The cloud check is what picks the
    // relay: a workspace this build only proxies to must go through its host.
    localMode: isLocalMode(),
    cloudWorkspace: isCloudWorkspace(workspaceId),
    apiUrl: API_URL,
  }
}

/** `sharedFileRoute` against the chat this component is rendered in. */
export function useSharedFileUrl(
  target: SharedFileLike,
  overrides: SharedFileOverrides = {},
): SharedFileRoute | null {
  const context = useSharedFileContext(overrides)
  const { kind, href, path } = target
  const { agentUrl, workspaceId, localMode, cloudWorkspace, apiUrl } = context
  return useMemo(
    () =>
      sharedFileRoute(
        { kind, href, path },
        { agentUrl, workspaceId, localMode, cloudWorkspace, apiUrl },
      ),
    [agentUrl, apiUrl, cloudWorkspace, href, kind, localMode, path, workspaceId],
  )
}
