// SPDX-License-Identifier: AGPL-3.0-or-later

import { prisma } from './prisma'
import { accessibleProjectsWhere } from './authz'
import { readChatTranscript } from './chat-mentionables'

export type HistoryKind = 'chat' | 'plan' | 'all'

export interface HistorySearchOptions {
  workspaceId: string
  userId?: string | null
  query?: string
  kind?: HistoryKind
  limit?: number
  excludeSessionId?: string
}

export interface HistorySearchResult {
  kind: 'chat' | 'plan'
  id: string
  title: string
  snippet: string
  score: number
  projectId?: string
  projectName?: string
  filename?: string
  overview?: string
  status?: string
  createdAt: string
  lastActivityAt: string
}

const limitOf = (value?: number) => Math.max(1, Math.min(50, Math.floor(Number.isFinite(value) ? value! : 8)))
const termsOf = (query = '') => query.toLowerCase().split(/\s+/).map((term) => term.replace(/[^\p{L}\p{N}_-]/gu, '')).filter(Boolean).slice(0, 12)
const textOf = (message: any) => typeof message?.content === 'string' ? message.content : ''
const titleOf = (session: any) => session.name?.trim() || session.inferredName?.trim() || textOf(session.messages?.find((message: any) => message.role === 'user')).slice(0, 100) || `Chat ${session.id.slice(0, 8)}`
const snippetOf = (text: string, terms: string[]) => {
  const clean = text.replace(/\s+/g, ' ').trim()
  const offset = terms.reduce((found, term) => {
    const index = clean.toLowerCase().indexOf(term)
    return index >= 0 && (found < 0 || index < found) ? index : found
  }, -1)
  const start = offset < 0 ? 0 : Math.max(0, offset - 100)
  return `${start ? '…' : ''}${clean.slice(start, start + 300)}${start + 300 < clean.length ? '…' : ''}`
}
const matches = (values: unknown[], terms: string[]) => {
  const text = values.filter((value): value is string => typeof value === 'string').join('\n').toLowerCase()
  const count = terms.filter((term) => text.includes(term)).length
  return count ? count / Math.max(1, terms.length) : terms.length ? 0 : 0.1
}

/** Workspace-level chats and plans. A membership row is what grants `workspace:read`. */
async function canReadWorkspaceLevel(workspaceId: string, userId?: string | null): Promise<boolean> {
  if (!userId) return true
  return Boolean(await (prisma as any).member.findFirst({ where: { workspaceId, userId, projectId: null }, select: { id: true } }))
}

function chatScope(
  workspaceId: string,
  ids: string[],
  includeWorkspace: boolean,
  excludeSessionId?: string,
  userId?: string | null,
): Record<string, unknown> | null {
  // Personal workspace-agent chats belong to their creator. Ownerless
  // workspace chats (project-anchored, scheduled, DM, Slack, legacy) stay
  // visible. Callers without a user id are internal and see every chat.
  const workspaceChat = userId
    ? { contextType: 'workspace', workspaceId, OR: [{ createdByUserId: userId }, { createdByUserId: null }] }
    : { contextType: 'workspace', workspaceId }
  const OR = [
    ...(includeWorkspace ? [workspaceChat] : []),
    ...(ids.length ? [{ contextType: 'project', contextId: { in: ids } }] : []),
  ]
  if (OR.length === 0) return null
  return { OR, ...(excludeSessionId ? { id: { not: excludeSessionId } } : {}) }
}

function planScope(workspaceId: string, ids: string[], includeWorkspace: boolean, scoped: boolean): Record<string, unknown> | null {
  if (!scoped) {
    return { OR: [{ workspaceId }, ...(ids.length ? [{ projectId: { in: ids } }] : [])] }
  }
  const OR = [
    ...(includeWorkspace ? [{ workspaceId, projectId: null }] : []),
    ...(ids.length ? [{ projectId: { in: ids } }] : []),
  ]
  return OR.length ? { OR } : null
}

async function projectIds(workspaceId: string, userId?: string | null): Promise<string[]> {
  const readable = userId ? { AND: [await accessibleProjectsWhere({ userId, via: 'session' }, workspaceId)] } : {}
  const projects = await (prisma as any).project.findMany({
    where: { workspaceId, hidden: false, ...readable },
    select: { id: true },
  })
  return projects.map((project: any) => project.id)
}

export async function searchWorkspaceHistory(options: HistorySearchOptions): Promise<{ results: HistorySearchResult[]; count: number }> {
  const limit = limitOf(options.limit)
  const terms = termsOf(options.query)
  const scoped = Boolean(options.userId)
  const includeWorkspace = await canReadWorkspaceLevel(options.workspaceId, options.userId)
  const ids = await projectIds(options.workspaceId, options.userId)
  const chats = chatScope(options.workspaceId, ids, includeWorkspace, options.excludeSessionId, options.userId)
  const plans = planScope(options.workspaceId, ids, includeWorkspace, scoped)
  const results: HistorySearchResult[] = []
  if (chats && (!options.kind || options.kind === 'all' || options.kind === 'chat')) {
    const sessions = await (prisma as any).chatSession.findMany({
      where: chats,
      include: {
        project: { select: { id: true, name: true } },
        messages: { where: { role: { in: ['user', 'assistant'] } }, orderBy: { createdAt: 'asc' }, take: 500, select: { role: true, content: true, createdAt: true } },
      },
      orderBy: { lastActiveAt: 'desc' },
      take: 500,
    })
    for (const session of sessions) {
      const title = titleOf(session)
      const score = matches([title, ...session.messages.map(textOf)], terms)
      if (!score) continue
      const message = [...session.messages].reverse().find((item: any) => textOf(item)) || { content: title }
      results.push({
        kind: 'chat', id: session.id, title, snippet: snippetOf(textOf(message), terms), score,
        ...(session.project ? { projectId: session.project.id, projectName: session.project.name } : {}),
        createdAt: new Date(session.createdAt).toISOString(),
        lastActivityAt: new Date(session.lastActiveAt || session.updatedAt).toISOString(),
      })
    }
  }
  if (plans && (!options.kind || options.kind === 'all' || options.kind === 'plan')) {
    const planRows = await (prisma as any).plan.findMany({
      where: plans,
      include: { project: { select: { id: true, name: true } } },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    })
    for (const plan of planRows) {
      const score = matches([plan.name, plan.overview, plan.content], terms)
      if (!score) continue
      results.push({
        kind: 'plan', id: plan.id, title: plan.name || plan.filename,
        filename: plan.filename, overview: plan.overview, status: plan.status,
        snippet: snippetOf(plan.overview || plan.content || plan.name, terms), score,
        ...(plan.project ? { projectId: plan.project.id, projectName: plan.project.name } : {}),
        createdAt: new Date(plan.createdAt).toISOString(), lastActivityAt: new Date(plan.updatedAt).toISOString(),
      })
    }
  }
  results.sort((a, b) => b.score - a.score || b.lastActivityAt.localeCompare(a.lastActivityAt))
  return { results: results.slice(0, limit), count: Math.min(results.length, limit) }
}

export async function renderWorkspaceTranscript(
  sessionId: string,
  options: { workspaceId: string; userId?: string | null; from?: number; limit?: number; maxBytes?: number },
) {
  const from = Math.max(0, options.from ?? 0)
  const take = Math.max(0, Math.min(options.limit ?? 100, 200))
  const result = await searchWorkspaceSession(sessionId, options, { skip: from, take })
  if (!result) return null
  const messages: Array<{ role: string; text: string; createdAt: string }> = []
  const maxBytes = Math.min(256 * 1024, Math.max(1024, options.maxBytes ?? 64 * 1024))
  let used = 0
  for (const message of result.messages) {
    const text = textOf(message)
    if (!text) continue
    const clipped = text.slice(0, Math.max(0, maxBytes - used))
    messages.push({ role: message.role, text: clipped, createdAt: new Date(message.createdAt).toISOString() })
    used += clipped.length
    if (clipped.length < text.length) break
  }
  // The page may not hold the chat's first user message, which names an
  // untitled chat; read just that one row when the session has no name.
  const firstUser = result.name?.trim() || result.inferredName?.trim()
    ? []
    : await (prisma as any).chatMessage.findMany({
        where: { sessionId, role: 'user' },
        orderBy: { createdAt: 'asc' },
        take: 1,
        select: { role: true, content: true },
      })
  return {
    sessionId, title: titleOf({ ...result, messages: firstUser }),
    ...(result.project ? { projectId: result.project.id, projectName: result.project.name } : {}),
    messages, truncated: used >= maxBytes || messages.length < (result._count?.messages ?? result.messages.length),
  }
}

/**
 * A chat transcript for the runtime's `read_history`, from whichever access
 * rule reaches the chat.
 *
 * A chat that belongs to this workspace renders as today. One that lives in
 * another workspace the person can open has no row in this workspace's history
 * scope, so it falls back to the same rule the "@" picker and `chat_handoff`
 * use (`readChatTranscript` → `resolveChatForUser`) — that is what makes the
 * pointer block's `read_history({kind:'chat', id, scope:'workspace'})` work for
 * every chat the picker offers (SHO-191). A chat the person cannot open, or a
 * caller with no identity to check against, returns null (the route's 404).
 */
export async function readRuntimeChatTranscript(
  sessionId: string,
  options: { workspaceId: string; userId?: string | null; from?: number; limit?: number },
) {
  const local = await renderWorkspaceTranscript(sessionId, options)
  if (local) return local
  if (!options.userId) return null
  const elsewhere = await readChatTranscript(options.userId, sessionId, {
    from: options.from,
    limit: options.limit,
  })
  if (!elsewhere) return null
  return {
    sessionId: elsewhere.id,
    title: elsewhere.title,
    ...(elsewhere.projectId ? { projectId: elsewhere.projectId } : {}),
    messages: elsewhere.messages,
    truncated: elsewhere.truncated,
  }
}

/**
 * One page of a chat's transcript. The page is cut in the query (PERF-38): it
 * used to load every message of the session and slice in Node, so a client
 * paging a long chat one message at a time read the whole chat per page.
 */
async function searchWorkspaceSession(
  sessionId: string,
  options: { workspaceId: string; userId?: string | null },
  page: { skip: number; take: number },
) {
  const includeWorkspace = await canReadWorkspaceLevel(options.workspaceId, options.userId)
  const ids = await projectIds(options.workspaceId, options.userId)
  const scope = chatScope(options.workspaceId, ids, includeWorkspace, undefined, options.userId)
  if (!scope) return null
  const transcriptRoles = { role: { in: ['user', 'assistant'] } }
  return (prisma as any).chatSession.findFirst({
    where: { id: sessionId, ...scope },
    include: {
      project: { select: { id: true, name: true } },
      messages: {
        where: transcriptRoles,
        orderBy: { createdAt: 'asc' },
        skip: page.skip,
        take: page.take,
        select: { role: true, content: true, createdAt: true },
      },
      _count: { select: { messages: { where: transcriptRoles } } },
    },
  })
}

export async function readWorkspacePlan(planId: string, options: { workspaceId: string; userId?: string | null }) {
  const scoped = Boolean(options.userId)
  const includeWorkspace = await canReadWorkspaceLevel(options.workspaceId, options.userId)
  const ids = await projectIds(options.workspaceId, options.userId)
  const scope = planScope(options.workspaceId, ids, includeWorkspace, scoped)
  if (!scope) return null
  const plan = await (prisma as any).plan.findFirst({
    where: { id: planId, ...scope },
    include: { project: { select: { id: true, name: true } } },
  })
  return plan ? { ...plan, createdAt: new Date(plan.createdAt).toISOString(), updatedAt: new Date(plan.updatedAt).toISOString() } : null
}
