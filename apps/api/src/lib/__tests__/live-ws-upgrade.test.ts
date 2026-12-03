// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-676 round 2 — the Live relay upgrade both composers share.
 *
 * The desktop boots `local-server.ts`, where `/api/ai` is LOCAL_ONLY and EZ
 * Mode voice mints its socket locally. The upgrade living only in `server.ts`
 * meant the mint succeeded and the socket was answered by nobody.
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { createLiveSessionTicket } from '../live-session-ticket'
import { NOT_LIVE_RELAY, upgradeLiveRelaySocket } from '../live-ws-upgrade'

/** Bearer auth needs the projects table; these cases only exercise the refusal. */
mock.module('../live-auth', () => ({
  authenticateLiveHeaders: async () => null,
}))

const WORKSPACE = 'ws_1'
const USER = 'user_1'
const PROJECT = 'proj_1'
const CHAT = 'chat_1'

function liveRequest(path: string, init: { upgrade?: boolean; protocols?: string } = {}): Request {
  const headers: Record<string, string> = {}
  if (init.upgrade !== false) headers.upgrade = 'websocket'
  if (init.protocols) headers['sec-websocket-protocol'] = init.protocols
  return new Request(`http://localhost:37411${path}`, { headers })
}

function recordingServer(accepts = true) {
  const calls: any[] = []
  return {
    calls,
    upgrade(_req: Request, options?: any) {
      calls.push(options)
      return accepts
    },
  }
}

function validTicket(): string {
  return createLiveSessionTicket({
    workspaceId: WORKSPACE,
    userId: USER,
    projectId: PROJECT,
    chatSessionId: CHAT,
    model: 'gemini-4-live',
  })
}

let server: ReturnType<typeof recordingServer>
beforeEach(() => {
  server = recordingServer()
})

describe('upgradeLiveRelaySocket', () => {
  test('ignores a plain HTTP request and an unrelated socket', async () => {
    expect(await upgradeLiveRelaySocket(liveRequest('/api/ai/v1/live/sessions', { upgrade: false }), server))
      .toBe(NOT_LIVE_RELAY)
    expect(await upgradeLiveRelaySocket(liveRequest('/api/preview/ws'), server)).toBe(NOT_LIVE_RELAY)
    expect(server.calls).toHaveLength(0)
  })

  test('a ticketed upgrade is accepted and carries the chat session, not a key', async () => {
    const result = await upgradeLiveRelaySocket(
      liveRequest(`/api/ai/v1/live/sessions?ticket=${encodeURIComponent(validTicket())}`),
      server,
    )
    expect(result).toBeUndefined()
    expect(server.calls).toHaveLength(1)
    const data = server.calls[0].data
    expect(data.kind).toBe('live-relay')
    expect(data.geminiTicket).toEqual({ chatSessionId: CHAT, projectId: PROJECT, model: 'gemini-4-live' })
    expect(data.tokenPayload).toMatchObject({ workspaceId: WORKSPACE, userId: USER, projectId: PROJECT })
  })

  test('a bad ticket is refused before anything else happens', async () => {
    const response = await upgradeLiveRelaySocket(
      liveRequest('/api/ai/v1/live/sessions?ticket=not-a-ticket'),
      server,
    )
    expect(response).toBeInstanceOf(Response)
    expect((response as Response).status).toBe(401)
    expect(server.calls).toHaveLength(0)
  })

  test('an expired ticket is refused', async () => {
    const expired = createLiveSessionTicket(
      { workspaceId: WORKSPACE, userId: USER, projectId: PROJECT, chatSessionId: CHAT, model: 'gemini-4-live' },
      Date.now() - 10 * 60 * 1000,
      60 * 1000,
    )
    const response = await upgradeLiveRelaySocket(
      liveRequest(`/api/ai/v1/live/sessions?ticket=${encodeURIComponent(expired)}`),
      server,
    )
    expect((response as Response).status).toBe(401)
  })

  test('the SDK subprotocol is echoed back as shogo-live', async () => {
    await upgradeLiveRelaySocket(
      liveRequest(`/api/ai/v1/live/sessions?ticket=${encodeURIComponent(validTicket())}`, {
        protocols: 'shogo-live, shogo-insecure-api-key.sk_test',
      }),
      server,
    )
    expect(server.calls[0].headers).toEqual({ 'Sec-WebSocket-Protocol': 'shogo-live' })
  })

  test('a ticket on the attach path is not accepted as attach auth', async () => {
    const response = await upgradeLiveRelaySocket(
      liveRequest(`/api/ai/v1/live/sessions/sess_1/attach?ticket=${encodeURIComponent(validTicket())}`, {
        protocols: 'shogo-live, shogo-insecure-api-key.sk_test',
      }),
      server,
    )
    expect((response as Response).status).toBe(401)
    expect(server.calls).toHaveLength(0)
  })

  test('an upgrade the runtime refuses surfaces as 500, not a hang', async () => {
    const refusing = recordingServer(false)
    const response = await upgradeLiveRelaySocket(
      liveRequest(`/api/ai/v1/live/sessions?ticket=${encodeURIComponent(validTicket())}`),
      refusing,
    )
    expect((response as Response).status).toBe(500)
  })
})
