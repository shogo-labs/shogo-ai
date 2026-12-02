// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Writes one agent-authored channel message per project id, so a spec can show
 * a channel whose message list is all agents without running a single agent.
 * Agent runs are what make team-chat seeds slow and flaky; SHO-628 only cares
 * what the rows render, so the rows are written straight to the stack's DB.
 *
 *   DATABASE_URL=file:… bun --no-env-file e2e/local/buddy-seed-messages.ts \
 *     <workspaceId> <conversationId> <projectId…>
 *
 * Prints `{ conversationId, count }`. Exits non-zero if the conversation or a
 * project is missing, so a red spec never reads as "the avatar is broken" when
 * the seed did not land.
 */
import { resolve } from "path"

// The API's Prisma client picks SQLite or Postgres at module load from
// SHOGO_LOCAL_MODE, and this script only ever writes to the local stack's
// SQLite file (see huddle-seed-user.ts for the whole story).
process.env.SHOGO_LOCAL_MODE = "true"
const { prisma } = await import("../../apps/api/src/lib/prisma")

const [workspaceId, conversationId, ...projectIds] = process.argv.slice(2)
if (!workspaceId || !conversationId || projectIds.length === 0) {
  throw new Error("usage: buddy-seed-messages.ts <workspaceId> <conversationId> <projectId…>")
}

const db = prisma as any
const conversation = await db.conversation.findFirst({ where: { id: conversationId, workspaceId } })
if (!conversation) throw new Error(`no conversation ${conversationId} in workspace ${workspaceId}`)

let seq = Number(conversation.lastSeq ?? 0)
const base = Date.now()
for (const [index, projectId] of projectIds.entries()) {
  const project = await db.project.findFirst({ where: { id: projectId, workspaceId }, select: { id: true, name: true } })
  if (!project) throw new Error(`no project ${projectId} in workspace ${workspaceId}`)
  seq += 1
  const at = new Date(base + index * 1000)
  await db.conversationMessage.create({
    data: {
      conversationId,
      workspaceId,
      seq,
      authorType: "agent",
      authorAgentRef: { projectId, name: project.name, iconUrl: null },
      agentStatus: "done",
      text: `Buddy row ${index + 1} from ${project.name}`,
      createdAt: at,
      updatedAt: at,
    },
  })
}
await db.conversation.update({
  where: { id: conversationId },
  data: { lastSeq: seq, lastMessageAt: new Date(base + projectIds.length * 1000) },
})
console.log(JSON.stringify({ conversationId, count: projectIds.length }))
await db.$disconnect?.()
