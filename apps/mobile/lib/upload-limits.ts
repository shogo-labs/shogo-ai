// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Upload ceilings for the client, resolved from the same switch the API reads.
 *
 * Local mode has no ceiling (SHO-627): the desktop writes the bytes to the
 * machine the person is using. A **cloud** team workspace opened from the
 * desktop still goes through the cloud API, so it keeps the cloud number —
 * that is why this takes a workspace id rather than only asking about mode.
 *
 * `undefined` means "no ceiling"; callers that need a number (a native picker)
 * pass `Infinity`.
 */
import { isLocalMode } from './local-mode'
import { isCloudWorkspace } from './workspace-route'

export type ClientUploadKind = 'team-chat' | 'agent-chat' | 'ide-drop'

const CLOUD_LIMITS: Record<ClientUploadKind, number> = {
  /** Team-chat attachments (matches `MAX_CONVERSATION_FILE_BYTES`). */
  'team-chat': 50 * 1024 * 1024,
  /** Agent-chat attachments: the paid ceiling (`config/usage-plans`). */
  'agent-chat': 500 * 1024 * 1024,
  /** IDE file-tree drop (base64-over-JSON writes). */
  'ide-drop': 25 * 1024 * 1024,
}

/** Bytes, or `undefined` when this client has no ceiling for the workspace. */
export function clientUploadLimit(
  kind: ClientUploadKind,
  workspaceId?: string | null,
): number | undefined {
  if (isLocalMode() && !isCloudWorkspace(workspaceId)) return undefined
  return CLOUD_LIMITS[kind]
}
