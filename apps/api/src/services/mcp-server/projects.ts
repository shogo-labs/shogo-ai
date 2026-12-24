// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `list_projects`, plus the project lookup every other tool uses.
 *
 * The list is exactly the one the app's project picker shows: the workspace's
 * projects the key's user can read (`accessibleProjectsWhere`), hidden ones
 * excluded. A name is resolved over that same list, so a project the person
 * cannot open is indistinguishable from one that does not exist — a 404, never
 * a 403.
 */

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { accessibleProjectsWhere } from '../../lib/authz'
import { prisma } from '../../lib/prisma'
import { parseProjectSettings } from '../../lib/project-settings'
import { ConversationError } from '../conversation.service'
import { runTool, type McpContext } from './shared'

export interface VisibleProject {
  id: string
  name: string
  description: string | null
  techStack: string | null
}

/** The workspace's projects the key's user may read, by name. */
export async function listVisibleProjects(ctx: McpContext): Promise<VisibleProject[]> {
  const where = await accessibleProjectsWhere(
    { userId: ctx.userId, via: 'apiKey', workspaceId: ctx.workspaceId },
    ctx.workspaceId,
  )
  const rows = await prisma.project.findMany({
    where: { AND: [{ workspaceId: ctx.workspaceId, hidden: false }, where] },
    select: { id: true, name: true, description: true, settings: true },
    orderBy: { name: 'asc' },
  })
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    techStack: (parseProjectSettings(row.settings)?.techStackId as string | undefined) ?? null,
  }))
}

/**
 * A project by id or exact name (case-insensitive). The name compare stays in
 * JS: `mode: 'insensitive'` is Postgres-only and this also runs on desktop's
 * SQLite.
 */
export async function resolveProjectRef(ctx: McpContext, ref: string): Promise<VisibleProject> {
  const projects = await listVisibleProjects(ctx)
  const wanted = ref.trim()
  const hit =
    projects.find((p) => p.id === wanted) ??
    projects.find((p) => p.name.toLowerCase() === wanted.toLowerCase())
  if (!hit) throw new ConversationError(404, 'not_found', `Project "${ref}" not found in this workspace`)
  return hit
}

function projectSummary(project: VisibleProject) {
  return {
    id: project.id,
    name: project.name,
    description: project.description,
    tech_stack: project.techStack,
  }
}

export function registerProjectTools(server: McpServer, ctx: McpContext): void {
  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description:
        'List the projects in this Shogo workspace (id, name, description, tech stack). Pass the id or the exact name as `project` to ask_agent.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    },
    async () =>
      runTool(async () => {
        const projects = await listVisibleProjects(ctx)
        return { projects: projects.map(projectSummary) }
      }),
  )
}
