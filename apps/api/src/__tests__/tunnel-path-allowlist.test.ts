// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The remote-access path allow-list (SHO-755).
 *
 * Default-deny: only the families the cloud actually relays to a paired
 * machine are allowed, and only when the switch is on. A path is matched on
 * its decoded segments, so an encoded or dot-segment variant of a refused path
 * cannot slip past a prefix test.
 *
 * Run: bun test apps/api/src/__tests__/tunnel-path-allowlist.test.ts
 */

import { afterEach, describe, expect, test } from 'bun:test'
import {
  isRemoteAccessEnabled,
  isTunnelPathAllowed,
  tunnelRequestRefusal,
} from '../lib/remote-access'

const previousSwitch = process.env.SHOGO_REMOTE_ACCESS_ENABLED

afterEach(() => {
  if (previousSwitch === undefined) delete process.env.SHOGO_REMOTE_ACCESS_ENABLED
  else process.env.SHOGO_REMOTE_ACCESS_ENABLED = previousSwitch
})

describe('isTunnelPathAllowed — the families the cloud relays', () => {
  const allowed = [
    // health probe (`POST /instances/:id/ping`)
    '/health',
    '/health?probe=1',
    // the agent runtime: chat, quick actions, logs, workspace downloads
    '/agent',
    '/agent/status',
    '/agent/chat',
    '/agent/chat/sess-1/stream?fromSeq=0',
    '/agent/quick-actions',
    '/agent/logs/stream',
    '/agent/workspace/download/project-a/out/report.pdf',
    // the agent-proxy wrapper a host-tunnel request keeps
    '/api/projects/p1/agent-proxy/agent/chat',
    '/api/workspaces/w1/agent-proxy/agent/chat',
    '/api/projects/p1/agent-proxy/agent/workspace/download/a/b.txt',
    // a project's own preview page and its assets
    '/api/projects/p1/agent-proxy/p/p1/',
    '/api/projects/p1/agent-proxy/p/p1/assets/index-abc.js',
    // the desktop data routes the remote interceptor rewrites to a machine
    '/api/projects',
    '/api/projects?workspaceId=w1',
    '/api/projects/p1',
    '/api/projects/p1/chat-sessions',
    '/api/chat-sessions',
    '/api/chat-sessions/cs1',
    '/api/chat-messages',
    '/api/chat-messages/cm1',
    '/api/tool-call-logs',
    '/api/tool-call-logs/t1',
    '/api/folders',
    '/api/folders/f1',
    '/api/starred-projects',
    // the machines snapshot relay
    '/api/local/machine',
    // cross-workspace hosted-forward
    '/api/internal/workspaces/w1/boards',
    '/api/internal/workspaces/w1/cards/c1',
  ]

  for (const path of allowed) {
    test(`allows ${path}`, () => {
      expect(isTunnelPathAllowed(path)).toBe(true)
    })
  }
})

describe('isTunnelPathAllowed — everything else is refused', () => {
  const refused = [
    // local files and their encoded / dot-segment variants
    '/api/local-files',
    '/api/local-files?path=/etc/passwd',
    '/api/local%2Dfiles',
    '/api/%6cocal-files',
    '/api/local-files/../local-files',
    '/api/chat-sessions/../../local-files',
    '/api/chat-sessions/%2e%2e/local-files',
    '/api/chat-sessions/%2e%2e%2flocal-files',
    '/api/chat-sessions%2f..%2flocal-files',
    '/api/chat-sessions/%252e%252e/local-files',
    '//api/local-files',
    '/api/chat-sessions\\..\\local-files',
    '/api/local-files%3Fx=1',
    '/api/local-files%00',
    '/api/local-files/./x',
    // local settings, shutdown/restart, shared-file tokens, machine management
    '/api/local/api-keys',
    '/api/local/shogo-key',
    '/api/local/llm-config',
    '/api/local/system/shutdown',
    '/api/local/system/restart',
    '/api/local/remote-hosts',
    '/api/local/logs',
    '/api/f/some-shared-token',
    '/api/machines',
    '/api/machines/m1/workspaces',
    // cloud-pinned project subpaths are never a machine's
    '/api/projects/p1/publish',
    '/api/projects/p1/unpublish',
    '/api/projects/p1/republish',
    '/api/projects/p1/thumbnail',
    '/api/projects/p1/s3/key',
    '/api/projects/p1/heartbeat/sync',
    // an agent-proxy wrapper is only the agent surface
    '/api/projects/p1/agent-proxy',
    '/api/projects/p1/agent-proxy/',
    '/api/projects/p1/agent-proxy/api/local-files',
    // a preview is only ever the project's own
    '/api/projects/p1/agent-proxy/p',
    '/api/projects/p1/agent-proxy/p/',
    '/api/projects/p1/agent-proxy/p/p2/',
    '/api/projects/p1/agent-proxy/p/p1/../p2/',
    '/api/projects/p1/agent-proxy/p/p1/%2e%2e/p2/',
    '/api/projects/p1/agent-proxy/p/p1%2f..%2fp2/',
    '/api/workspaces/w1/agent-proxy/p/p1/',
    '/api/projects/p1/agent-proxy/agent-proxy/agent/chat',
    '/api/workspaces/w1/agent-proxy',
    '/api/workspaces/w1/agent-proxy/api/local-files',
    '/api/workspaces/w1',
    '/api/workspaces/w1/conversations/events',
    // other API families
    '/api/auth/session',
    '/api/billing/status',
    '/api/admin/settings',
    '/api/instances',
    '/api/instances/ws',
    '/api/internal/projects/p1/publish',
    '/api/internal/workspaces',
    '/api/internal/workspaces/w1',
    // shapes that are not a path at all
    '',
    '/',
    'api/projects',
    '/__test/echo',
  ]

  for (const path of refused) {
    test(`refuses ${JSON.stringify(path)}`, () => {
      expect(isTunnelPathAllowed(path)).toBe(false)
    })
  }
})

describe('the switch', () => {
  test('is off unless the env var is exactly "true"', () => {
    delete process.env.SHOGO_REMOTE_ACCESS_ENABLED
    expect(isRemoteAccessEnabled()).toBe(false)
    process.env.SHOGO_REMOTE_ACCESS_ENABLED = 'false'
    expect(isRemoteAccessEnabled()).toBe(false)
    process.env.SHOGO_REMOTE_ACCESS_ENABLED = '1'
    expect(isRemoteAccessEnabled()).toBe(false)
    process.env.SHOGO_REMOTE_ACCESS_ENABLED = 'TRUE'
    expect(isRemoteAccessEnabled()).toBe(false)
    process.env.SHOGO_REMOTE_ACCESS_ENABLED = 'true'
    expect(isRemoteAccessEnabled()).toBe(true)
  })

  test('tunnelRequestRefusal refuses every path while the switch is off', () => {
    delete process.env.SHOGO_REMOTE_ACCESS_ENABLED
    expect(tunnelRequestRefusal({ path: '/agent/chat' })?.code).toBe('remote_access_disabled')
    process.env.SHOGO_REMOTE_ACCESS_ENABLED = 'true'
    expect(tunnelRequestRefusal({ path: '/agent/chat' })).toBeNull()
  })

  test('tunnelRequestRefusal refuses a path off the allow-list even with the switch on', () => {
    process.env.SHOGO_REMOTE_ACCESS_ENABLED = 'true'
    const refusal = tunnelRequestRefusal({ path: '/api/local-files' })
    expect(refusal?.code).toBe('remote_access_path_refused')
    expect(refusal?.status).toBe(403)
    expect(refusal?.body.error.code).toBe('remote_access_path_refused')
  })
})
