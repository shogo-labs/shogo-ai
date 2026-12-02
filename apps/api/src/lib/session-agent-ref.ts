// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Which agent a chat session speaks for (`project:<id>` / `workspace`).
 *
 * The session is the only record of who owns a watch, so every place that
 * groups watches by agent has to answer this the same way. Two copies had
 * drifted (`p:<id>` / `ws` vs `project:<id>` / `workspace`), which is why
 * nothing could collapse two chats of one agent into one update (SHO-636).
 */

export const WORKSPACE_AGENT_REF = 'workspace'

/** The agent a target (a run, a tag, an agent ref) belongs to. */
export function agentRefOf(target: { projectId?: string | null } | null | undefined): string {
  return target?.projectId ? `project:${target.projectId}` : WORKSPACE_AGENT_REF
}

/** The agent a chat session belongs to, or null for no session. */
export function sessionAgentRef(
  session: { contextType?: string | null; contextId?: string | null } | null | undefined,
): string | null {
  if (!session) return null
  return session.contextType === 'project' && session.contextId
    ? `project:${session.contextId}`
    : WORKSPACE_AGENT_REF
}
