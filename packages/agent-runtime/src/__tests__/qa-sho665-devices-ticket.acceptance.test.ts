// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-665: the "Your devices" list is fetched with the turn's requester ticket.
 *
 * On a desktop the pairings live in Shogo Cloud, so the local API relays this
 * call there with the desktop's sign-in key — and the cloud only believes that
 * relay when the person it names is the key's own owner. Without the ticket on
 * this call the local API has nobody to check, answers `{ devices: [] }`, and
 * the block silently disappears, which is what the card reports.
 */
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { AgentGateway } from '../gateway'

const DIR = '/tmp/qa-sho665-devices-ticket'
const ENV_KEYS = ['PROJECT_ID', 'WORKSPACE_ID', 'SHOGO_API_URL', 'RUNTIME_AUTH_SECRET', 'WORKSPACE_ANCHOR_PROJECT_ID']
let saved: Record<string, string | undefined> = {}
let originalFetch: typeof fetch

const DEVICES = [
  { id: 'inst-samsara', name: 'samsara', os: 'darwin', arch: 'arm64', online: true, lastSeenAt: '2026-12-02T00:00:00.000Z' },
]

beforeEach(() => {
  saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]))
  originalFetch = globalThis.fetch
  process.env.PROJECT_ID = 'proj-sho665'
  process.env.WORKSPACE_ID = 'ws-sho665'
  process.env.SHOGO_API_URL = 'http://api.test'
  process.env.RUNTIME_AUTH_SECRET = 'wrt_qa_sho665'
  delete process.env.WORKSPACE_ANCHOR_PROJECT_ID

  rmSync(DIR, { recursive: true, force: true })
  mkdirSync(join(DIR, 'memory'), { recursive: true })
  mkdirSync(join(DIR, 'skills'), { recursive: true })
  writeFileSync(
    join(DIR, 'config.json'),
    JSON.stringify({
      heartbeatInterval: 1800,
      heartbeatEnabled: false,
      quietHours: { start: '23:00', end: '07:00', timezone: 'UTC' },
      channels: [],
      model: { provider: 'anthropic', name: 'claude-sonnet-4-5' },
    }),
  )
  writeFileSync(join(DIR, 'AGENTS.md'), '# Agent\nYou are a test agent.')
})

afterEach(() => {
  globalThis.fetch = originalFetch
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  rmSync(DIR, { recursive: true, force: true })
})

/** Run the turn's device-list fetch and report the headers it carried. */
async function fetchDevices(ticket?: string): Promise<{ block: string | null; headers: Headers[] }> {
  const headers: Headers[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith('/api/internal/devices')) {
      return Response.json({ error: 'unexpected call' }, { status: 500 })
    }
    headers.push(new Headers(init?.headers))
    return Response.json({ devices: DEVICES })
  }) as typeof fetch

  const gateway = new AgentGateway(DIR, 'proj-sho665') as unknown as {
    buildDevicesContext: (ticket?: string) => Promise<string | null>
  }
  return { block: await gateway.buildDevicesContext(ticket), headers }
}

describe('SHO-665 — the device list is fetched as the turn’s person', () => {
  test('the turn’s requester ticket rides on the call, and the block still renders', async () => {
    const { block, headers } = await fetchDevices('ticket-for-the-signed-in-person')

    expect(headers).toHaveLength(1)
    expect(headers[0]!.get('X-Requester-Ticket')).toBe('ticket-for-the-signed-in-person')
    // The runtime token still authenticates the call itself.
    expect(headers[0]!.get('x-runtime-token')).toBe('wrt_qa_sho665')
    expect(block).toContain('## Your devices')
    expect(block).toContain('**samsara** (online)')
  })

  test('a turn with nobody behind it sends no ticket — the API answers with no devices', async () => {
    const { headers } = await fetchDevices()

    expect(headers).toHaveLength(1)
    expect(headers[0]!.get('X-Requester-Ticket')).toBeNull()
  })
})
