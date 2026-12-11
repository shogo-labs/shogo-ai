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

/**
 * The one file ceiling the app enforces for conversation uploads, matching the
 * API's `MAX_ATTACHMENT_BYTES` (SHO-702). It is the route's hard limit, not a
 * plan entitlement: team chat accepts a file this big from any workspace.
 *
 * Agent chat is different and deliberately has no entry here — its cap is the
 * plan's (`FREE_CHAT_ATTACHMENT_BYTES` 100 MB / `PAID_CHAT_ATTACHMENT_BYTES`
 * 500 MB, SHO-370), which the API resolves and the client reads from
 * `/api/billing/workspace-plan`. A constant here would be a promise the server
 * does not keep on a free workspace.
 */
export const CLIENT_ATTACHMENT_LIMIT = 500 * 1024 * 1024

/**
 * Bytes for a client-side check, or `undefined` when this client has no number
 * of its own to enforce.
 *
 * `agent-chat` returns `undefined` on purpose: the composer passes the cap the
 * API reported for the workspace (`useBillingData().chatAttachmentBytes`), and
 * an unknown plan must not fall back to the paid number.
 */
const CLOUD_LIMITS: Record<Exclude<ClientUploadKind, 'agent-chat'>, number> = {
  /** Team-chat attachments (`MAX_ATTACHMENT_BYTES` on the API). */
  'team-chat': CLIENT_ATTACHMENT_LIMIT,
  /** IDE file-tree drop (base64-over-JSON writes). */
  'ide-drop': 25 * 1024 * 1024,
}

/** Bytes, or `undefined` when this client has no ceiling for the workspace. */
export function clientUploadLimit(
  kind: ClientUploadKind,
  workspaceId?: string | null,
): number | undefined {
  if (kind === 'agent-chat') return undefined
  if (isLocalMode() && !isCloudWorkspace(workspaceId)) return undefined
  return CLOUD_LIMITS[kind]
}
