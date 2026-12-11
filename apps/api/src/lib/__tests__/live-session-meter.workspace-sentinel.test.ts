// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-679 regression: a Live session started from a workspace chat with **no
 * attached project** must still write its meter row.
 *
 * The runtime token for a project-less workspace carries the `'workspace'`
 * sentinel projectId (`build-workspace-env.ts`). Writing that string into
 * `live_session_meters.project_id` is a Postgres FK violation, so the upsert
 * threw, no row landed, and the SDK's sideband attach then answered
 * 403 `session_not_found` for a session that had been created fine — 25 of 25
 * sessions from the Nada workspace chat on Dec 3.
 *
 * The prisma double below enforces the FK (a non-null projectId must be a
 * known project), so these tests fail the way production failed, not just on a
 * field comparison.
 *
 *   bun test apps/api/src/lib/__tests__/live-session-meter.workspace-sentinel.test.ts
 */

import { describe, test, expect, beforeEach, mock } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

const REAL_PROJECTS = new Set(['proj-real'])
const rows = new Map<string, Record<string, any>>()
const upsertCalls: any[] = []
const consumeUsageCalls: any[] = []

const liveSessionMeter = {
  async upsert(args: any) {
    const projectId = args.create.projectId
    // live_session_meters_projectId_fkey: a non-null projectId must exist.
    if (projectId !== null && !REAL_PROJECTS.has(projectId)) {
      throw new Error(
        'Foreign key constraint violated on the fields: (`projectId`)',
      )
    }
    upsertCalls.push(args)
    const row = { billed: false, seconds: 0, rawUsd: 0, billedUsd: 0, ...args.create }
    rows.set(args.create.sessionId, row)
    return row
  },
  async updateMany(args: any) {
    const row = rows.get(args.where.sessionId)
    if (!row) return { count: 0 }
    if (args.where.billed === false && row.billed) return { count: 0 }
    Object.assign(row, args.data)
    return { count: 1 }
  },
  async findUnique(args: any) {
    return rows.get(args.where.sessionId) ?? null
  },
}

mock.module('../prisma', () => ({ prisma: { liveSessionMeter } }))
mock.module('../../routes/ai-proxy', () => ({ recordUsage: () => {} }))
mock.module('../../services/billing-runtime', () => ({
  consumeUsage: async (params: any) => {
    consumeUsageCalls.push(params)
    return { success: true }
  },
}))
mock.module('../../services/model-registry.service', () => ({
  getMergedModelEntrySync: (id: string) =>
    id === 'gpt-live-1'
      ? { id: 'gpt-live-1', provider: 'openai', apiModel: 'gpt-live-1', kind: 'live', usdPerMinute: 0.06 }
      : undefined,
}))

const { ensureLiveSessionMeter, finalizeLiveSessionMeter } = await import('../live-session-meter')
const { prisma } = await import('../prisma')

function token(projectId: string) {
  return {
    projectId,
    workspaceId: 'ws-nada',
    userId: 'member-1',
    type: 'ai-proxy' as const,
    authKind: 'runtime' as const,
    iat: 0,
    exp: 0,
  } as any
}

function context(sessionId: string, projectId: string) {
  return {
    sessionId,
    tokenPayload: token(projectId),
    model: 'gpt-live-1',
    transport: 'webrtc' as const,
    responseIds: new Set<string>(),
  }
}

beforeEach(() => {
  rows.clear()
  upsertCalls.length = 0
  consumeUsageCalls.length = 0
})

describe('ensureLiveSessionMeter — non-project tokens bill the workspace', () => {
  test("a 'workspace' sentinel writes the meter row with projectId null", async () => {
    await ensureLiveSessionMeter(context('live-workspace-1', 'workspace'))

    expect(upsertCalls).toHaveLength(1)
    expect(upsertCalls[0].create).toMatchObject({
      sessionId: 'live-workspace-1',
      workspaceId: 'ws-nada',
      memberId: 'member-1',
      projectId: null,
      model: 'gpt-live-1',
      transport: 'webrtc',
    })
    expect(rows.get('live-workspace-1')).toBeDefined()
  })

  test.each(['api-key', 'system', 'workspace', 'ws_ws-nada'])(
    "sentinel '%s' never becomes a Project FK",
    async (sentinel) => {
      await ensureLiveSessionMeter(context(`live-${sentinel}`, sentinel))
      expect(upsertCalls).toHaveLength(1)
      expect(upsertCalls[0].create.projectId).toBeNull()
    },
  )

  test('a real project id is passed through unchanged', async () => {
    await ensureLiveSessionMeter(context('live-real-1', 'proj-real'))
    expect(upsertCalls[0].create.projectId).toBe('proj-real')
  })

  test('the fake FK really rejects an unknown project id', async () => {
    // Guards the harness: if this stopped throwing, the cases above would pass
    // vacuously.
    await expect(
      (prisma as any).liveSessionMeter.upsert({ where: { sessionId: 'x' }, create: { sessionId: 'x', projectId: 'workspace' } }),
    ).rejects.toThrow(/foreign key/i)
  })
})

describe('finalizeLiveSessionMeter — a null-project row bills the workspace', () => {
  test('charges ai_live_session_minutes to the workspace, not a project', async () => {
    await ensureLiveSessionMeter(context('live-workspace-2', 'workspace'))
    await finalizeLiveSessionMeter(context('live-workspace-2', 'workspace'), {
      confirmed: true,
      seconds: 300,
    })

    expect(consumeUsageCalls).toHaveLength(1)
    const charge = consumeUsageCalls[0]
    expect(charge.workspaceId).toBe('ws-nada')
    expect(charge.projectId).toBeNull()
    expect(charge.memberId).toBe('member-1')
    expect(charge.actionType).toBe('ai_live_session_minutes')
    // 5 minutes at $0.06/min, marked up like a project row.
    expect(charge.rawUsd).toBeCloseTo(0.3, 6)
    expect(charge.billedUsd).toBeGreaterThan(0.3)
    expect(rows.get('live-workspace-2')?.billed).toBe(true)
  })
})

describe('one shared sentinel check', () => {
  function tsFiles(dir: string, out: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) tsFiles(full, out)
      else if (entry.name.endsWith('.ts')) out.push(full)
    }
    return out
  }

  test('exactly one isNonProjectSentinel definition in apps/api/src, imported everywhere', () => {
    const srcRoot = join(import.meta.dir, '..', '..')
    const definitions = tsFiles(srcRoot)
      .filter((file) => /(?:function|const)\s+isNonProjectSentinel\b/.test(readFileSync(file, 'utf8')))
      .map((file) => file.slice(srcRoot.length + 1))
    expect(definitions).toEqual(['lib/project-sentinel.ts'])

    for (const importer of ['routes/ai-proxy.ts', 'routes/tools-proxy.ts', 'lib/live-session-meter.ts']) {
      expect(readFileSync(join(srcRoot, importer), 'utf8')).toMatch(
        /import \{[^}]*isNonProjectSentinel[^}]*\} from '(?:\.\.\/lib\/project-sentinel|\.\/project-sentinel)'/,
      )
    }
  })
})
