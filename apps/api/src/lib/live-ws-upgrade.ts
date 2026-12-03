// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The Live relay's WebSocket upgrade, shared by every API composer.
 *
 * `apps/api/src/entry.ts` boots `local-server.ts` on desktop and `server.ts`
 * everywhere else. EZ Mode voice is mounted on both — `/api/voice/live/session`
 * answers a desktop with the same socket URL — and `/api/ai` is LOCAL_ONLY, so
 * that socket is never relayed to cloud. An upgrade wired into one composer
 * only is therefore not "half working": on the other surface the mint succeeds
 * and the socket it hands back is answered by nobody (SHO-676).
 *
 * Keeping the upgrade here, as one function both composers call, is what stops
 * the two from drifting again.
 */

import { authenticateLiveHeaders } from './live-auth'
import { verifyLiveSessionTicket } from './live-session-ticket'

export const LIVE_SESSIONS_WS_PATH = '/api/ai/v1/live/sessions'
export const LIVE_ATTACH_WS_PATH_RE = /^\/api\/ai\/v1\/live\/sessions\/([^/]+)\/attach$/

/** Not a Live relay socket — the caller should keep dispatching. */
export const NOT_LIVE_RELAY = Symbol('not-live-relay')

/**
 * `undefined` means the socket was upgraded (the fetch handler must return
 * undefined), a `Response` is the refusal to return, and `NOT_LIVE_RELAY`
 * means this request belongs to some other route.
 */
export type LiveRelayUpgradeResult = Response | undefined | typeof NOT_LIVE_RELAY

interface UpgradeableServer {
  upgrade: (req: Request, options?: any) => boolean
}

export async function upgradeLiveRelaySocket(
  req: Request,
  server: UpgradeableServer,
): Promise<LiveRelayUpgradeResult> {
  if (req.headers.get('upgrade')?.toLowerCase() !== 'websocket') return NOT_LIVE_RELAY
  const url = new URL(req.url)
  const livePrimary = url.pathname === LIVE_SESSIONS_WS_PATH
  const liveAttach = LIVE_ATTACH_WS_PATH_RE.exec(url.pathname)
  if (!livePrimary && !liveAttach) return NOT_LIVE_RELAY

  // EZ Mode's Gemini socket carries a short-lived ticket instead of an
  // Authorization header: the browser composes nothing and holds no key,
  // and the relay rebuilds the setup from the ticket's chat session.
  const geminiTicket = livePrimary ? verifyLiveSessionTicket(url.searchParams.get('ticket')) : null
  const tokenPayload = geminiTicket
    ? {
        projectId: geminiTicket.projectId,
        workspaceId: geminiTicket.workspaceId,
        userId: geminiTicket.userId,
        type: 'ai-proxy' as const,
        authKind: 'session' as const,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(geminiTicket.exp / 1000),
      }
    : await authenticateLiveHeaders(req.headers)
  if (!tokenPayload) return new Response('Unauthorized', { status: 401 })

  let sessionId: string | undefined
  try {
    sessionId = liveAttach ? decodeURIComponent(liveAttach[1]) : undefined
  } catch {
    return new Response('Invalid session id', { status: 400 })
  }

  const data = {
    kind: 'live-relay' as const,
    tokenPayload,
    ...(sessionId ? { sessionId, attach: true } : {}),
    ...(geminiTicket
      ? {
          geminiTicket: {
            chatSessionId: geminiTicket.chatSessionId,
            projectId: geminiTicket.projectId,
            model: geminiTicket.model,
          },
        }
      : {}),
  }

  const upgradeOptions: Record<string, unknown> = { data }
  if (req.headers.get('sec-websocket-protocol')?.includes('shogo-insecure-api-key.')) {
    upgradeOptions.headers = { 'Sec-WebSocket-Protocol': 'shogo-live' }
  }
  if (server.upgrade(req, upgradeOptions)) return undefined
  return new Response('Live WebSocket upgrade failed', { status: 500 })
}
