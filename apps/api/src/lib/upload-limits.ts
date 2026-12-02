// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Upload ceilings, resolved from one switch.
 *
 * Local mode (`SHOGO_LOCAL_MODE=true` — the desktop app, docker self-host)
 * writes uploads to the machine the person is already using, so it has no
 * ceiling (SHO-627). Cloud keeps the numbers below, including a cloud team
 * workspace opened from the desktop: that goes through the cloud API.
 *
 * Every API check reads this helper rather than the constant, so the same call
 * site is the gate on both surfaces and a 413 quotes the number it enforced.
 *
 * Transcoding is deliberately not routed through here: `transcodeAudioToM4a`
 * decodes in memory, so its bound holds in every mode.
 */
import { isLocalMode } from './federated-upstream'
import { MAX_CONVERSATION_FILE_BYTES } from './conversation-files'

/**
 * Which stored file the check guards. The number is the same for all of them
 * today; naming the kind keeps "which cap applies where" in one place instead
 * of four literals.
 */
export type UploadKind = 'conversation-file' | 'agent-attachment' | 'agent-reply-media'

const CLOUD_LIMITS: Record<UploadKind, number> = {
  'conversation-file': MAX_CONVERSATION_FILE_BYTES,
  'agent-attachment': MAX_CONVERSATION_FILE_BYTES,
  'agent-reply-media': MAX_CONVERSATION_FILE_BYTES,
}

/** The ceiling in bytes, or `null` when this deployment has none. */
export function uploadLimitBytes(kind: UploadKind): number | null {
  if (isLocalMode()) return null
  return CLOUD_LIMITS[kind]
}

/** `50 MB` — the number a 413 shows, from the same source as the check. */
export function formatUploadLimit(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`
}
