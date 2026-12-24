// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Server-set `safety_identifier` for every OpenAI request on our key (SHO-731).
 *
 * OpenAI asks callers to attach a stable, opaque per-end-user identifier so a
 * policy action can target one person instead of the whole organization. The
 * value is an HMAC over the acting user (else the workspace), so it is stable
 * across pods and regions, reveals nothing about the user (no email, no raw
 * id), and stays under OpenAI's 64-character limit.
 */
import { createHmac } from 'node:crypto'
import { getProxySecret } from './ai-proxy-token'

const KEY_LABEL = 'openai-safety-identifier:v1'

function key(): Buffer {
  return createHmac('sha256', getProxySecret()).update(KEY_LABEL).digest()
}

/** `sid_` + base64url(HMAC-SHA256(key, subject)) — 47 characters. */
export function openaiSafetyIdentifierForSubject(subject: string): string {
  return `sid_${createHmac('sha256', key()).update(subject).digest('base64url')}`
}

/**
 * The identifier for a proxied request: the acting user when there is one
 * (`actingUserId`, else `userId` — the same precedence as
 * `resolveUsageMemberId`), otherwise the workspace. The SHO-590
 * `usageMemberId` hint is attribution only and is never used here.
 */
export function openaiSafetyIdentifier(p: {
  userId?: string | null
  actingUserId?: string | null
  workspaceId: string
}): string {
  const memberId = p.actingUserId || p.userId || null
  return openaiSafetyIdentifierForSubject(memberId ? `u:${memberId}` : `w:${p.workspaceId}`)
}
