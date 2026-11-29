// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Uploads whose body is a file rather than a JSON document are streamed
 * through the proxies instead of buffered: a chat attachment
 * (`PUT /agent/chat/attachments`) and a write into the IDE file tree
 * (`PUT /agent/workspace/files/*`). Every other proxy route buffers the body
 * (`c.req.text()` / `c.req.arrayBuffer()`) before forwarding, which is fine for
 * a chat turn and fatal for a 200 MB archive: the API would hold one copy in
 * memory and hand the runtime another, which is exactly what made large
 * attachments time out (SHO-213). A local-mode IDE drop has no ceiling at all
 * (SHO-627), so the same rule has to cover it.
 *
 * The proxies stream these paths' bodies straight through. The runtime pipes
 * the bytes to disk as they arrive, so neither side ever holds the file.
 */

import { getChatAttachmentCapForPaid } from '../config/usage-plans'
import { hasPaidSubscription } from '../services/billing-runtime'
import { isLocalMode } from './federated-upstream'

/** The runtime route that accepts streamed attachment bytes. */
export const CHAT_ATTACHMENT_UPLOAD_PATH = '/agent/chat/attachments'

/** The runtime routes that accept raw bytes for a file in the IDE tree. */
export const WORKSPACE_FILE_WRITE_PREFIX = '/agent/workspace/files/'

/**
 * Header the API proxy sets on a streamed upload so the runtime can enforce the
 * same cap on the real byte count when `content-length` is missing or lies
 * (a chunked body). The runtime only ever *lowers* its own cap from this.
 */
export const CHAT_ATTACHMENT_MAX_BYTES_HEADER = 'x-attachment-max-bytes'

/**
 * True when this proxied request is an attachment upload, i.e. its body is
 * subject to the plan's attachment cap.
 */
export function isChatAttachmentUpload(method: string, path: string): boolean {
  return method.toUpperCase() === 'PUT' && path === CHAT_ATTACHMENT_UPLOAD_PATH
}

/**
 * True when this proxied request carries file bytes rather than a JSON
 * document. Those are the requests the proxies must stream, and the ones a
 * paired-machine tunnel (which relays bodies as text frames) cannot carry.
 */
export function isFileUpload(method: string, path: string): boolean {
  if (method.toUpperCase() !== 'PUT') return false
  return path === CHAT_ATTACHMENT_UPLOAD_PATH || path.startsWith(WORKSPACE_FILE_WRITE_PREFIX)
}

/**
 * True when an upload's body *is* the file's bytes.
 *
 * `isFileUpload` is method+path only, so it also matches the ordinary IDE save:
 * `PUT /agent/workspace/files/<path>` with the `{content|contentBase64}`
 * envelope as JSON. A paired-machine tunnel relays bodies as text frames, so
 * only the raw form is unrelayable — treating every save as a raw upload
 * refused every save on a paired machine.
 */
export function isRawFileUpload(method: string, path: string, contentType: string | undefined): boolean {
  if (!isFileUpload(method, path)) return false
  // The attachment route has no envelope form: its body is always the file's
  // bytes, so a `.json` attachment goes up as `application/json` and is still raw.
  if (path === CHAT_ATTACHMENT_UPLOAD_PATH) return true
  const type = (contentType ?? '').split(';')[0]!.trim().toLowerCase()
  if (!type) return true
  return !(type === 'application/json' || type === 'text/json' || type.endsWith('+json'))
}

export interface ChatAttachmentCap {
  /**
   * Per-attachment cap in bytes for this workspace's plan. `null` = no cap,
   * which is local mode (SHO-627): the bytes land on this machine.
   */
  capBytes: number | null
  plan: 'free' | 'paid'
}

/**
 * Resolve the per-attachment cap for a workspace. Free is a hard 100 MB; every
 * paid tier gets the 500 MB body ceiling. Local mode has none: the desktop
 * writes to the user's own disk, so the proxy neither refuses a large body nor
 * hands the runtime a cap to enforce. This is the API's source of truth — the
 * runtime and the client both read the same numbers from `config/usage-plans`.
 */
export async function resolveChatAttachmentCap(workspaceId: string): Promise<ChatAttachmentCap> {
  if (isLocalMode()) return { capBytes: null, plan: 'paid' }
  let paid: boolean
  try {
    paid = await hasPaidSubscription(workspaceId)
  } catch (error) {
    // Both proxies call this inside the catch-all that answers 502
    // `proxy_error`, so a transient billing/DB failure must not turn a healthy
    // upload into a 502. Fall back to the paid cap — still bounded by the API
    // body limit and the runtime's own ceiling — and log it.
    console.warn(
      `[chat-attachment] hasPaidSubscription failed for workspace ${workspaceId}; using the paid cap`,
      error instanceof Error ? error.message : error,
    )
    paid = true
  }
  return { capBytes: getChatAttachmentCapForPaid(paid), plan: paid ? 'paid' : 'free' }
}

/** The 413 body both proxies return when a declared upload exceeds the cap. */
export function chatAttachmentTooLargeBody(cap: ChatAttachmentCap & { capBytes: number }): {
  error: {
    code: 'attachment_too_large'
    message: string
    limitBytes: number
    plan: 'free' | 'paid'
    upgrade: boolean
  }
} {
  const limitMb = Math.round(cap.capBytes / (1024 * 1024))
  return {
    error: {
      code: 'attachment_too_large',
      message:
        cap.plan === 'free'
          ? `Free workspaces can attach files up to ${limitMb} MB. Upgrade to Basic or higher for up to 500 MB.`
          : `Attachments are limited to ${limitMb} MB.`,
      limitBytes: cap.capBytes,
      plan: cap.plan,
      upgrade: cap.plan === 'free',
    },
  }
}
