// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA gate for SHO-631 — publishing desktop projects into a cloud workspace the
 * user already has.
 *
 * Three things the route/service tests did not pin:
 *
 *  1. The instance that *holds* the destination workspaces must answer the
 *     picker itself. A receiving instance asks no further: on Shogo Cloud there
 *     is no `SHOGO_API_KEY` in the API process, so "ask the cloud" answers `[]`
 *     — an empty picker for a user who owns workspaces — and on any instance
 *     that does have a key it asks its own cloud back, which is the wrong list.
 *  2. A project that was already handed over once (it carries
 *     `movedToWorkspaceId`) must land *without* that marker: the copy is live at
 *     the destination, so it would show "This project moved to <itself>" with a
 *     "Switch back" button. `Workspace` rows already clear their bookkeeping
 *     this way.
 *  3. A trigger aimed at a project (`targetProjectId`) belongs to that project
 *     for the per-project handover, exactly like a schedule that runs in the
 *     project's chat.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { setupChannelsTestDb } from './helpers/channels-test-db'

const { dir: dbDir } = setupChannelsTestDb()
void dbDir

/** A cloud API process: signed into nothing upstream, so no SHOGO_API_KEY. */
const restoreEnv = {
  SHOGO_API_KEY: process.env.SHOGO_API_KEY,
  SHOGO_CLOUD_URL: process.env.SHOGO_CLOUD_URL,
  SHOGO_API_URL: process.env.SHOGO_API_URL,
}
delete process.env.SHOGO_API_KEY
delete process.env.SHOGO_CLOUD_URL

const { Hono } = await import('hono')
const { prisma } = await import('../lib/prisma')
const { workspaceMoveRoutes } = await import('../routes/workspace-moves')
const { rewriteRowForMove } = await import('../services/workspace-move/records')
const { buildHandover } = await import('../services/workspace-move/handover')

const me = { userId: 'u-qa-631' }
const ws = { mine: 'ws-qa-631-mine', memberOf: 'ws-qa-631-member', cloud: 'ws-qa-631-cloud' }

const app = new Hono()
app.use('*', async (c, next) => {
  c.set('auth', { ...me, isAuthenticated: true, via: 'session' } as any)
  await next()
})
app.route('/api/workspace-moves', workspaceMoveRoutes())
const server = Bun.serve({ port: 0, fetch: (req) => app.fetch(req) })

/** A stand-in for the *desktop's* cloud, to prove the picker never uses it. */
const stubCloud = Bun.serve({
  port: 0,
  fetch: async () =>
    Response.json({
      workspaces: [{ workspaceId: ws.cloud, name: 'Some Other Cloud', region: null, usedBytes: 0, limitBytes: null, kind: 'team' }],
    }),
})

async function post(path: string, body: unknown = {}) {
  const res = await fetch(`http://127.0.0.1:${server.port}/api/workspace-moves${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any }
}

beforeAll(async () => {
  await prisma.user.create({ data: { id: me.userId, email: 'qa631@example.com', name: 'QA' } as any })
  await prisma.workspace.create({ data: { id: ws.mine, name: 'Studio Cloud', slug: 'qa-631-mine', kind: 'team' } as any })
  await prisma.workspace.create({ data: { id: ws.memberOf, name: 'Someone Else', slug: 'qa-631-member', kind: 'team' } as any })
  await prisma.member.create({ data: { userId: me.userId, workspaceId: ws.mine, role: 'owner' } as any })
  await prisma.member.create({ data: { userId: me.userId, workspaceId: ws.memberOf, role: 'member' } as any })
})

afterAll(async () => {
  server.stop(true)
  stubCloud.stop(true)
  await prisma.$disconnect()
  if (restoreEnv.SHOGO_API_KEY !== undefined) process.env.SHOGO_API_KEY = restoreEnv.SHOGO_API_KEY
  if (restoreEnv.SHOGO_CLOUD_URL !== undefined) process.env.SHOGO_CLOUD_URL = restoreEnv.SHOGO_CLOUD_URL
  if (restoreEnv.SHOGO_API_URL !== undefined) process.env.SHOGO_API_URL = restoreEnv.SHOGO_API_URL
})

describe('SHO-631: the destination picker is answered by the instance that holds the workspaces', () => {
  test('with no cloud credential (the cloud itself), it lists this instance’s own workspaces', async () => {
    const res = await post('/targets', {})
    expect(res.status).toBe(200)
    const offered = (res.json.workspaces as Array<{ workspaceId: string }>).map((row) => row.workspaceId)
    // The card's whole point: a workspace the user owns is offered as a destination.
    expect(offered).toContain(ws.mine)
    // ... and one they are only a member of is not (it would 403 at plan time).
    expect(offered).not.toContain(ws.memberOf)
  })

  test('with a cloud credential, it answers from its own database rather than its cloud', async () => {
    process.env.SHOGO_API_KEY = 'shogo_sk_qa631'
    process.env.SHOGO_CLOUD_URL = `http://127.0.0.1:${stubCloud.port}`
    try {
      const res = await post('/targets', {})
      expect(res.status).toBe(200)
      const offered = (res.json.workspaces as Array<{ workspaceId: string }>).map((row) => row.workspaceId)
      expect(offered).toContain(ws.mine)
      // The mediator's list, not the cloud's: a remote answer here means the
      // request was forwarded to whatever `SHOGO_CLOUD_URL` names.
      expect(offered).not.toContain(ws.cloud)
    } finally {
      delete process.env.SHOGO_API_KEY
      delete process.env.SHOGO_CLOUD_URL
    }
  })
})

describe('SHO-631: a project copy lands live, without the source’s move bookkeeping', () => {
  test('the destination copy carries no `movedToWorkspaceId` / `movedAt`', () => {
    // Derived from the clock, not a literal: the marker is only ever asserted
    // to be *cleared*, so any past instant does, and a hard-coded date would
    // rot (see scripts/check-test-clock.ts).
    const handedOverAt = new Date(Date.now() - 86_400_000)
    const row = {
      id: 'p-qa-631',
      workspaceId: 'ws-source',
      name: 'Shogo Learn',
      movedToWorkspaceId: 'ws-source-cloud',
      movedAt: handedOverAt,
    }
    const ctx = {
      moveId: 'move-qa-631',
      sourceWorkspaceId: 'ws-source',
      targetWorkspaceId: 'ws-target',
      movedIds: new Set(['p-qa-631']),
      existingTarget: true,
      projectNames: {},
    }
    const copy = rewriteRowForMove('Project', row, ctx)
    expect({ movedToWorkspaceId: copy.movedToWorkspaceId ?? null, movedAt: copy.movedAt ?? null }).toEqual({
      movedToWorkspaceId: null,
      movedAt: null,
    })
    // Everything else about the copy is unchanged: same name, derived id, the
    // target's workspace, no source folder.
    expect(copy).toMatchObject({ name: 'Shogo Learn', workspaceId: 'ws-target', folderId: null })
    expect(copy.id).not.toBe(row.id)
    // The source row itself is untouched: it is the one that keeps the marker.
    expect(row.movedToWorkspaceId).toBe('ws-source-cloud')
  })

  test('a first move is unaffected (nothing to clear)', () => {
    const copy = rewriteRowForMove(
      'Project',
      { id: 'p-qa-631-b', workspaceId: 'ws-source', name: 'Shogo Bench' },
      {
        moveId: 'move-qa-631',
        sourceWorkspaceId: 'ws-source',
        targetWorkspaceId: 'ws-target',
        movedIds: new Set(['p-qa-631-b']),
        existingTarget: true,
        projectNames: {},
      },
    )
    expect(copy.movedToWorkspaceId ?? null).toBe(null)
    expect(copy.name).toBe('Shogo Bench')
  })
})

describe('SHO-631: per-project handover finds every automation a moved project owns', () => {
  test('a schedule in the project chat and a trigger aimed at the project both belong to it', () => {
    const rows = new Map<string, any[]>([
      [
        'ChatSession',
        [
          { id: 'chat-learn', contextType: 'project', contextId: 'p-learn' },
          { id: 'chat-stay', contextType: 'project', contextId: 'p-stay' },
        ],
      ],
      ['Goal', [{ id: 'goal-learn', projectId: 'p-learn' }]],
      [
        'AgentSchedule',
        [
          { id: 'sched-learn', name: 'Learn daily', enabled: true, chatSessionId: 'chat-learn' },
          { id: 'sched-goal', name: 'Learn goal', enabled: true, goalId: 'goal-learn' },
          { id: 'sched-stay', name: 'Stay daily', enabled: true, chatSessionId: 'chat-stay' },
        ],
      ],
      [
        'EventSubscription',
        [
          { id: 'trig-learn', name: 'Learn trigger', enabled: true, targetProjectId: 'p-learn' },
          { id: 'trig-chat', name: 'Learn chat trigger', enabled: true, chatSessionId: 'chat-learn' },
          { id: 'trig-stay', name: 'Stay trigger', enabled: true, targetProjectId: 'p-stay' },
        ],
      ],
    ])
    const handover = buildHandover('move-qa-631', rows)
    const forProject = (list: typeof handover.schedules) =>
      list.filter((row) => row.projectId === 'p-learn').map((row) => row.sourceId)
    expect(forProject(handover.schedules).sort()).toEqual(['sched-goal', 'sched-learn'])
    expect(forProject(handover.triggers).sort()).toEqual(['trig-chat', 'trig-learn'])
    // The project that stayed behind is attributed to itself, so a scoped
    // switch over leaves it alone.
    expect(handover.schedules.find((row) => row.sourceId === 'sched-stay')?.projectId).toBe('p-stay')
  })
})
