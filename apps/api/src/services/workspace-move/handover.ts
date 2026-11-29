// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Handover: nothing runs twice.
 *
 * A workspace's schedules and triggers are the only parts of it that *do*
 * something on their own. If both copies were live, every cron would fire twice
 * and every trigger would answer a message twice, so:
 *
 *   1. the records phase writes every `AgentSchedule` and `EventSubscription`
 *      to the target **disabled**, remembering what it was at the source;
 *   2. "Switch over" disables them at the source **first**, then enables the
 *      ones that were on at the target — at no point are both enabled;
 *   3. "Switch back" is the same in reverse, so a user who changes their mind
 *      gets their source back exactly as it was.
 *
 * The source workspace is never deleted (decision D1): it keeps its rows and
 * files, gains a "Moved to <target>" marker, and is otherwise untouched.
 */

import { deriveMoveId } from './ids'
import type { MoveHandoverState, MoveRow } from './types'

export type HandoverKind = 'schedule' | 'trigger'

/**
 * Read the handover state off a `WorkspaceMove` row.
 *
 * The SQLite Json column does not round-trip an **empty** array: `[]` comes
 * back as the string `"[]"`, while a non-empty array comes back as an array.
 * A workspace with no schedules (or no triggers) is the common case, and it
 * crashed the handover phase on `.map` — after every byte had already copied,
 * so the move failed at the last step with the target half-populated. Normalise
 * on read rather than trust the driver.
 */
export function readHandover(raw: unknown): MoveHandoverState {
  const value = (raw ?? {}) as Record<string, unknown>
  const state: MoveHandoverState = {
    schedules: handoverRows(value.schedules),
    triggers: handoverRows(value.triggers),
  }
  if (typeof value.switchedOverAt === 'string') state.switchedOverAt = value.switchedOverAt
  return state
}

function handoverRows(value: unknown): MoveHandoverState['schedules'] {
  if (Array.isArray(value)) return value as MoveHandoverState['schedules']
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      if (Array.isArray(parsed)) return parsed as MoveHandoverState['schedules']
    } catch {
      // A value that is neither an array nor JSON is not a row set.
    }
  }
  return []
}

/**
 * Which project each schedule/trigger belongs to.
 *
 * A move into an existing workspace hands over only the selected projects, so
 * the switch has to reach exactly the automations those projects own — not the
 * whole workspace's (SHO-631). The rows themselves say so:
 *
 *   - a schedule runs in a project chat (`chatSessionId`) or for a goal
 *     (`goalId`), and both name a project;
 *   - a trigger aimed at a project names it in `targetProjectId`, or reports
 *     into a project chat.
 *
 * A project chat stores its project in `contextId` (there is no `projectId`
 * column) and in `ChatSessionProject`; a schedule created from the workspace
 * chat belongs to no project and is attributed `null`.
 */
function projectAttribution(rows: Map<string, MoveRow[]>): {
  byProjectChat: (sessionId: unknown) => string | null
  byGoal: (goalId: unknown) => string | null
} {
  const sessionProject = new Map<string, string>()
  for (const link of rows.get('ChatSessionProject') ?? []) {
    const sessionId = String(link.chatSessionId ?? '')
    const projectId = String(link.projectId ?? '')
    if (sessionId && projectId) sessionProject.set(sessionId, projectId)
  }
  for (const session of rows.get('ChatSession') ?? []) {
    const id = String(session.id ?? '')
    if (!id || sessionProject.has(id)) continue
    const projectId =
      session.contextType === 'project' && typeof session.contextId === 'string' ? session.contextId : null
    if (projectId) sessionProject.set(id, projectId)
  }
  const goalProject = new Map<string, string>()
  for (const goal of rows.get('Goal') ?? []) {
    const projectId = typeof goal.projectId === 'string' ? goal.projectId : null
    if (projectId && goal.id) goalProject.set(String(goal.id), projectId)
  }
  return {
    byProjectChat: (sessionId) => (typeof sessionId === 'string' ? (sessionProject.get(sessionId) ?? null) : null),
    byGoal: (goalId) => (typeof goalId === 'string' ? (goalProject.get(goalId) ?? null) : null),
  }
}

export function buildHandover(moveId: string, rows: Map<string, MoveRow[]>): MoveHandoverState {
  const attribution = projectAttribution(rows)
  const schedules = (rows.get('AgentSchedule') ?? []).map((row) => ({
    sourceId: String(row.id),
    targetId: deriveMoveId(moveId, String(row.id)),
    name: String(row.name ?? 'Schedule'),
    enabled: row.enabled !== false,
    projectId: attribution.byProjectChat(row.chatSessionId) ?? attribution.byGoal(row.goalId),
  }))
  const triggers = (rows.get('EventSubscription') ?? []).map((row) => ({
    sourceId: String(row.id),
    targetId: deriveMoveId(moveId, String(row.id)),
    name: String(row.name ?? 'Trigger'),
    enabled: row.enabled !== false,
    projectId:
      (typeof row.targetProjectId === 'string' ? row.targetProjectId : null) ??
      attribution.byProjectChat(row.chatSessionId),
  }))
  return { schedules, triggers }
}

export interface HandoverSwitch {
  kind: HandoverKind
  ids: string[]
  enabled: boolean
}

export interface HandoverSides {
  source: {
    /** Enable or disable schedules/triggers *at the source*, by source id. */
    setEnabled(input: HandoverSwitch): Promise<void>
    /**
     * Write (or clear, with null) the "Moved to <target>" marker — on the given
     * projects when they are named (a partial move into an existing workspace),
     * on the whole workspace otherwise.
     */
    markMoved(targetWorkspaceId: string | null, projectIds?: string[] | null): Promise<void>
  }
  target: {
    /** Enable or disable the same rows at the target, by derived id. */
    setEnabled(input: HandoverSwitch): Promise<void>
  }
}

/**
 * Which automations a switch reaches.
 *
 * `null` is a whole-workspace move: every schedule and trigger that travelled.
 * A list of project ids is a partial move into an existing workspace, where only
 * those projects' automations may flip and the rest of the source keeps running
 * (SHO-631). A row whose project cannot be determined is left alone: it is not
 * provably part of the moved project, and a cron left running twice is exactly
 * what the handover exists to prevent.
 */
export interface HandoverScope {
  projectIds?: string[] | null
}

function rowsInScope(
  state: MoveHandoverState,
  kind: HandoverKind,
  scope: HandoverScope,
): MoveHandoverState['schedules'] {
  const rows = kind === 'schedule' ? state.schedules : state.triggers
  if (!scope.projectIds) return rows
  const wanted = new Set(scope.projectIds)
  return rows.filter((row) => Boolean(row.projectId) && wanted.has(row.projectId!))
}

/** Ids that were on at the source, i.e. the ones that should be live at the target. */
function liveIds(rows: MoveHandoverState['schedules']): string[] {
  return rows.filter((row) => row.enabled).map((row) => row.targetId)
}

/**
 * Hand the workspace over. Order is the contract: the source goes quiet before
 * the target wakes up, never the other way round.
 */
export async function switchOver(
  sides: HandoverSides,
  state: MoveHandoverState,
  targetWorkspaceId: string,
  scope: HandoverScope = {},
): Promise<void> {
  for (const kind of ['schedule', 'trigger'] as const) {
    const rows = rowsInScope(state, kind, scope)
    const sourceIds = rows.map((row) => row.sourceId)
    if (sourceIds.length) await sides.source.setEnabled({ kind, ids: sourceIds, enabled: false })
    const targetIds = liveIds(rows)
    if (targetIds.length) await sides.target.setEnabled({ kind, ids: targetIds, enabled: true })
  }
  await sides.source.markMoved(targetWorkspaceId, scope.projectIds ?? null)
}

/** Put the source back the way it was and quiet the target. */
export async function switchBack(
  sides: HandoverSides,
  state: MoveHandoverState,
  scope: HandoverScope = {},
): Promise<void> {
  for (const kind of ['schedule', 'trigger'] as const) {
    const rows = rowsInScope(state, kind, scope)
    const targetIds = rows.map((row) => row.targetId)
    if (targetIds.length) await sides.target.setEnabled({ kind, ids: targetIds, enabled: false })
    const live = rows.filter((row) => row.enabled).map((row) => row.sourceId)
    if (live.length) await sides.source.setEnabled({ kind, ids: live, enabled: true })
  }
  await sides.source.markMoved(null, scope.projectIds ?? null)
}
