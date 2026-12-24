// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance — SHO-679: a GPT-Live session started from a workspace chat
 * with **no attached project** must write its meter row, and the sideband
 * attach must then succeed instead of answering 403 `session_not_found`.
 *
 * The dev-side tests pin `billingProjectId()` in isolation. This file walks the
 * path the user actually walked, with the real meter and the real relay and a
 * prisma double that enforces `live_session_meters_projectId_fkey`, so the
 * workspace sentinel fails exactly the way production failed:
 *
 *   AC1  A `session.start` carrying a `'workspace'` token lands a meter row with
 *        `projectId: null` + the token's workspace/member, and a sideband
 *        `attach` for that id opens the upstream attach socket — no 403.
 *   AC2  A real project token still writes its project id unchanged.
 *   AC3  A meter write that fails is reported loudly and does not swallow the
 *        rest of the `session.started` frame (duration still recorded) or the
 *        call itself.
 *
 *   bun test apps/api/src/__tests__/qa-sho679-workspace-live-attach.acceptance.test.ts
 */

import { describe, test, expect, beforeEach, afterEach, mock } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'

// ─── Mutable fixture state ─────────────────────────────────────────────────

const REAL_PROJECTS = new Set(['proj_real'])
const meterRows = new Map<string, Record<string, any>>()
const updateManyCalls: Array<Record<string, any>> = []
let failMeter = false

const liveSessionMeter = {
  async upsert(args: any) {
    if (failMeter) throw new Error('Foreign key constraint violated on the fields: (`projectId`)')
    const projectId = args.create.projectId
    // live_session_meters_projectId_fkey: a non-null projectId must exist.
    if (projectId !== null && projectId !== undefined && !REAL_PROJECTS.has(projectId)) {
      throw new Error('Foreign key constraint violated on the fields: (`projectId`)')
    }
    const existing = meterRows.get(args.create.sessionId)
    const row = existing
      ? { ...existing, ...(args.update ?? {}) }
      : args.create
    meterRows.set(args.create.sessionId, row)
    return row
  },
  async updateMany(args: any) {
    updateManyCalls.push(args)
    const row = meterRows.get(args.where.sessionId)
    if (!row) return { count: 0 }
    if (args.where.billed === false && row.billed) return { count: 0 }
    Object.assign(row, args.data)
    return { count: 1 }
  },
  async findUnique(args: any) {
    return meterRows.get(args.where.sessionId) ?? null
  },
}

mock.module('../lib/prisma', () => withPrismaExports({ prisma: { liveSessionMeter } }))

mock.module('../routes/ai-proxy', () => ({ recordUsage: () => {} }))

mock.module('../services/billing-runtime', () => ({
  consumeUsage: async () => ({ success: true }),
}))

const GPT_LIVE = {
  id: 'gpt-live-1',
  provider: 'openai',
  apiModel: 'gpt-live-1',
  displayName: 'GPT-Live 1',
  shortDisplayName: 'GPT-Live 1',
  tier: 'standard',
  family: 'gpt',
  generation: 'current',
  kind: 'live',
  billingModel: 'gpt-live-1',
  maxOutputTokens: 0,
  usdPerMinute: 0.06,
}

mock.module('../services/model-registry.service', () => ({
  getMergedModelEntrySync: (id: string) => (id === 'gpt-live-1' ? GPT_LIVE : undefined),
  getMergedCatalogSync: () => [GPT_LIVE],
}))

mock.module('../services/provider-credentials.service', () => ({
  getNativeProviderApiKeySync: () => 'openai-key',
}))

mock.module('../services/visible-models.service', () => ({
  isModelProviderConfigured: () => true,
  resolveVisibleModelsForWorkspace: async () => ({ catalogModels: [GPT_LIVE], openrouterModels: [] }),
}))

mock.module('../services/workspace-models.service', () => ({
  isModelVisibleForWorkspace: async () => true,
  getAllowedModelIds: async () => null,
}))

mock.module('../services/access-policy.service', () => ({
  checkModelAccess: async () => ({ allowed: true }),
}))

mock.module('../services/billing.service', () => ({
  checkUsageBalance: async () => ({ ok: true }),
}))

mock.module('../lib/cloud-urls', () => ({ getShogoCloudUrl: () => 'https://cloud.example' }))

// ─── Harness ───────────────────────────────────────────────────────────────

class FakeSocket {
  static instances: FakeSocket[] = []
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((event: unknown) => void) | null = null
  onclose: ((event: unknown) => void) | null = null
  onerror: ((error: unknown) => void) | null = null
  constructor(
    readonly url: string,
    readonly init?: { headers?: Record<string, string> },
  ) {
    FakeSocket.instances.push(this)
  }
  send(data: unknown) {
    this.sent.push(String(data))
  }
  close() {}
  open() {
    this.onopen?.()
  }
  receive(frame: Record<string, unknown>) {
    this.onmessage?.({ data: new TextEncoder().encode(JSON.stringify(frame)) })
  }
  parsed() {
    return this.sent.map((frame) => JSON.parse(frame))
  }
}

const { liveRelayOpen, liveRelayMessage } = await import('../lib/live-session-relay')

function workspaceToken(overrides: Record<string, unknown> = {}) {
  return {
    projectId: 'workspace',
    workspaceId: 'ws_nada',
    userId: 'member-1',
    type: 'ai-proxy' as const,
    authKind: 'runtime' as const,
    iat: 0,
    exp: 0,
    ...overrides,
  }
}

function fakeClient(data: Record<string, unknown>) {
  const sent: string[] = []
  return {
    data,
    sent,
    send(raw: unknown) {
      sent.push(typeof raw === 'string' ? raw : new TextDecoder().decode(raw as Uint8Array))
    },
    parsed: () => sent.map((frame) => JSON.parse(frame)),
    close() {},
  }
}

function errorCodes(client: { parsed: () => any[] }) {
  return client.parsed().filter((frame) => frame?.type === 'error').map((frame) => frame.error?.code)
}

async function flush(times = 8) {
  for (let i = 0; i < times; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const originalWebSocket = (globalThis as any).WebSocket
const originalConsoleError = console.error
let loggedErrors: string[] = []

beforeEach(() => {
  FakeSocket.instances = []
  meterRows.clear()
  updateManyCalls.length = 0
  failMeter = false
  loggedErrors = []
  delete process.env.SHOGO_LOCAL_MODE
  delete process.env.SHOGO_API_KEY
  ;(globalThis as any).WebSocket = FakeSocket
  console.error = (...args: unknown[]) => {
    loggedErrors.push(args.map((arg) => String(arg)).join(' '))
  }
})

afterEach(() => {
  ;(globalThis as any).WebSocket = originalWebSocket
  console.error = originalConsoleError
})

/** Open a primary (non-sideband) Live socket and drive it to `session.started`. */
async function startWorkspaceSession(sessionId: string, tokenPayload = workspaceToken()) {
  const client = fakeClient({ kind: 'live-relay', tokenPayload })
  liveRelayOpen(client)
  liveRelayMessage(client, JSON.stringify({ type: 'session.start', session: { model: 'gpt-live-1' } }))
  await flush()

  const upstream = FakeSocket.instances[0]
  expect(upstream).toBeDefined()
  upstream.open()
  upstream.receive({ type: 'session.started', session: { id: sessionId } })
  await flush()
  return { client, upstream }
}

function openAttach(sessionId: string, tokenPayload = workspaceToken()) {
  const client = fakeClient({
    kind: 'live-relay',
    tokenPayload,
    sessionId,
    attach: true,
  })
  liveRelayOpen(client)
  return client
}

// ─── AC1 ───────────────────────────────────────────────────────────────────

describe('SHO-679 AC1 — a workspace-chat Live session attaches instead of 403', () => {
  test("session.start on a 'workspace' token writes the row with projectId null", async () => {
    await startWorkspaceSession('live_ws_1')

    const row = meterRows.get('live_ws_1')
    expect(row).toBeDefined()
    expect(row!.projectId).toBeNull()
    expect(row!.workspaceId).toBe('ws_nada')
    expect(row!.memberId).toBe('member-1')
    expect(row!.model).toBe('gpt-live-1')
    expect(row!.transport).toBe('websocket')
  })

  test('the sideband attach for that session opens upstream — no session_not_found', async () => {
    await startWorkspaceSession('live_ws_2')
    const upstreamsBefore = FakeSocket.instances.length

    const attach = openAttach('live_ws_2')
    await flush()

    expect(errorCodes(attach)).toEqual([])
    expect(attach.sent).toEqual([])
    const attachSocket = FakeSocket.instances[upstreamsBefore]
    expect(attachSocket).toBeDefined()
    expect(attachSocket.url).toContain('/v1/live/sessions/live_ws_2/attach')
  })

  test('the WebRTC mint path writes the same null-project row', async () => {
    // The WebRTC mint calls the meter directly (live-webrtc.ts:148-154); this is
    // the path the failing evals used.
    const { ensureLiveSessionMeter } = await import('../lib/live-session-meter')
    await ensureLiveSessionMeter({
      sessionId: 'live_webrtc_1',
      tokenPayload: workspaceToken() as any,
      model: 'gpt-live-1',
      transport: 'webrtc',
      responseIds: new Set<string>(),
    })
    expect(meterRows.get('live_webrtc_1')!.projectId).toBeNull()
  })
})

// ─── AC2 ───────────────────────────────────────────────────────────────────

describe('SHO-679 AC2 — a real project token is unchanged', () => {
  test('a project chat still records its project id and attaches', async () => {
    await startWorkspaceSession('live_proj_1', workspaceToken({ projectId: 'proj_real' }))
    expect(meterRows.get('live_proj_1')!.projectId).toBe('proj_real')

    const upstreamsBefore = FakeSocket.instances.length
    const attach = openAttach('live_proj_1', workspaceToken({ projectId: 'proj_real' }))
    await flush()
    expect(errorCodes(attach)).toEqual([])
    expect(FakeSocket.instances[upstreamsBefore]?.url).toContain('/v1/live/sessions/live_proj_1/attach')
  })
})

// ─── AC3 ───────────────────────────────────────────────────────────────────

describe('SHO-679 AC3 — a failed meter write is loud and does not drop the frame', () => {
  test('logs the ids and still records the session duration', async () => {
    failMeter = true
    const client = fakeClient({ kind: 'live-relay', tokenPayload: workspaceToken() })
    liveRelayOpen(client)
    liveRelayMessage(client, JSON.stringify({ type: 'session.start', session: { model: 'gpt-live-1' } }))
    await flush()

    const upstream = FakeSocket.instances[0]
    upstream.open()
    upstream.receive({ type: 'session.started', session: { id: 'live_fail_1', usage: { seconds: 42 } } })
    await flush()

    // One error-level line, carrying the ids SigNoz needs to find it.
    const meterLogs = loggedErrors.filter((line) => line.includes('Live') && line.includes('live_fail_1'))
    expect(meterLogs).toHaveLength(1)
    const payload = JSON.parse(meterLogs[0].slice(meterLogs[0].indexOf('{')))
    expect(payload).toMatchObject({
      sessionId: 'live_fail_1',
      workspaceId: 'ws_nada',
      projectId: 'workspace',
      model: 'gpt-live-1',
      transport: 'websocket',
    })
    expect(payload.error).toContain('Foreign key')

    // The rest of the frame still ran: the duration reached the meter update.
    expect(updateManyCalls.some((call) => call.data?.seconds === 42)).toBe(true)
    // And the caller keeps its live call.
    expect(errorCodes(client)).toEqual([])
  })
})
