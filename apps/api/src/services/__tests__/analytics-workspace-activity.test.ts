// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Admin AI Analytics → Workspace activity.
 *
 * The "Msgs" column only counted chats joined to a project, so a workspace
 * whose people chat with the companion / workspace agent (`chat_sessions`
 * with `contextType = 'workspace'` and `workspaceId` set) showed 0 messages
 * next to real spend. And API-key spend with no project (the desktop app's
 * "Shogo Local" key) had no column to explain it.
 *
 *   bun --no-env-file test apps/api/src/services/__tests__/analytics-workspace-activity.test.ts
 */

import { beforeAll, describe, expect, test } from 'bun:test'
import { setupChannelsTestDb } from '../../__tests__/helpers/channels-test-db'

setupChannelsTestDb()

const { prisma } = await import('../../lib/prisma')
const analytics = await import('../analytics.service')
const db = prisma as any

describe('getWorkspaceActivityTable', () => {
  const suffix = crypto.randomUUID().slice(0, 8)
  let wsId = ''

  beforeAll(async () => {
    const user = await db.user.create({ data: { name: 'Activity User', email: `activity-${suffix}@example.com` } })
    const ws = await db.workspace.create({ data: { name: `Activity ${suffix}`, slug: `activity-${suffix}`, kind: 'team' } })
    wsId = ws.id
    await db.member.create({ data: { userId: user.id, workspaceId: ws.id, role: 'owner' } })
    const project = await db.project.create({ data: { name: 'P', workspaceId: ws.id } })

    const projectChat = await db.chatSession.create({
      data: { inferredName: 'project chat', contextType: 'project', contextId: project.id },
    })
    const workspaceChat = await db.chatSession.create({
      data: { inferredName: 'companion', contextType: 'workspace', workspaceId: ws.id },
    })

    const now = Date.now()
    await db.chatMessage.createMany({
      data: [
        { sessionId: projectChat.id, role: 'user', content: 'build it', createdAt: new Date(now - 60_000) },
        { sessionId: projectChat.id, role: 'assistant', content: 'ok', createdAt: new Date(now - 59_000) },
        { sessionId: workspaceChat.id, role: 'user', content: 'hi', createdAt: new Date(now - 50_000) },
        { sessionId: workspaceChat.id, role: 'user', content: 'and again', createdAt: new Date(now - 40_000) },
        { sessionId: workspaceChat.id, role: 'assistant', content: 'hello', createdAt: new Date(now - 39_000) },
      ],
    })

    const base = { workspaceId: ws.id, memberId: user.id, source: 'daily', balanceBefore: 0, balanceAfter: 0 }
    await db.usageEvent.createMany({
      data: [
        { ...base, projectId: project.id, actionType: 'chat_message', billedUsd: 2 },
        { ...base, projectId: null, actionType: 'ai_proxy_completion', billedUsd: 5 },
        { ...base, projectId: project.id, actionType: 'ai_proxy_completion', billedUsd: 1 },
      ],
    })
  })

  test('counts user messages from workspace chats as well as project chats', async () => {
    const { workspaces } = await analytics.getWorkspaceActivityTable('30d', { excludeInternal: false, limit: 100 })
    const row = workspaces.find((w) => w.workspaceId === wsId)
    expect(row).toBeDefined()
    expect(row!.messages).toBe(3)
    expect(row!.projects).toBe(1)
  })

  test('reports the API-key spend with no project next to the total', async () => {
    const { workspaces } = await analytics.getWorkspaceActivityTable('30d', { excludeInternal: false, limit: 100 })
    const row = workspaces.find((w) => w.workspaceId === wsId)!
    expect(row.spendUsd).toBeCloseTo(8, 9)
    expect(row.apiSpendUsd).toBeCloseTo(5, 9)
  })
})
