// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Short-lived tickets for EZ Mode's Gemini Live socket.
 *
 * A browser can't set headers on a WebSocket, and the conversation prompt must
 * not travel to it: the route composes the setup server-side and hands the
 * browser a URL that names the chat session and expires in minutes. The relay
 * recovers the same identity from the ticket when the socket opens, then loads
 * the project and composes the setup itself.
 */

import { createHmac } from 'crypto'
import { safeTokenEqual } from './crypto-util'
import { getSigningSecret } from './runtime-token'
import { verificationSecrets } from './signing-secret-rotation'

export interface LiveSessionTicket {
  workspaceId: string
  userId: string
  projectId: string
  chatSessionId: string
  model: string
  exp: number
}

export const LIVE_SESSION_TICKET_TTL_MS = 2 * 60 * 1000

function sign(payload: string, secret = getSigningSecret()): string {
  return createHmac('sha256', secret).update(`live-session:${payload}`).digest('hex')
}

export function createLiveSessionTicket(
  input: Omit<LiveSessionTicket, 'exp'>,
  now = Date.now(),
  ttlMs = LIVE_SESSION_TICKET_TTL_MS,
): string {
  const payload = Buffer.from(JSON.stringify({ ...input, exp: now + ttlMs })).toString('base64url')
  return `${payload}.${sign(payload)}`
}

export function verifyLiveSessionTicket(
  ticket: string | null | undefined,
  now = Date.now(),
): LiveSessionTicket | null {
  if (!ticket || ticket.length > 2048) return null
  const dot = ticket.indexOf('.')
  if (dot <= 0) return null
  const payload = ticket.slice(0, dot)
  const given = ticket.slice(dot + 1)
  if (!verificationSecrets(getSigningSecret()).some((secret) => safeTokenEqual(given, sign(payload, secret)))) return null
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (
      typeof parsed?.workspaceId !== 'string' ||
      typeof parsed?.userId !== 'string' ||
      typeof parsed?.projectId !== 'string' ||
      typeof parsed?.chatSessionId !== 'string' ||
      typeof parsed?.model !== 'string' ||
      typeof parsed?.exp !== 'number' ||
      parsed.exp < now
    ) {
      return null
    }
    return {
      workspaceId: parsed.workspaceId,
      userId: parsed.userId,
      projectId: parsed.projectId,
      chatSessionId: parsed.chatSessionId,
      model: parsed.model,
      exp: parsed.exp,
    }
  } catch {
    return null
  }
}
