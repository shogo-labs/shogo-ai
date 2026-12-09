// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
import { describe, expect, test } from 'bun:test'
import { composioUserIdAllowed } from '../tools-proxy-policy'

const deps = {
  projectInWorkspace: async (projectId: string, workspaceId: string) =>
    workspaceId === 'ws-1' && (projectId === 'p-1' || projectId === 'p-2'),
}
const projectCaller = { projectId: 'p-1', workspaceId: 'ws-1', userId: 'u-1' }
const workspaceCaller = { projectId: 'workspace', workspaceId: 'ws-1', userId: 'u-1' }

describe('composioUserIdAllowed', () => {
  test('a project token reaches its workspace-scoped, project-scoped and legacy ids', async () => {
    expect(await composioUserIdAllowed('shogo_u-1_ws-1', projectCaller, deps)).toBe(true)
    expect(await composioUserIdAllowed('shogo_u-1_ws-1_p-1', projectCaller, deps)).toBe(true)
    expect(await composioUserIdAllowed('shogo_u-1_p-1', projectCaller, deps)).toBe(true)
  })

  test('a project token never reaches another project, even in its own workspace', async () => {
    expect(await composioUserIdAllowed('shogo_u-1_ws-1_p-2', projectCaller, deps)).toBe(false)
    expect(await composioUserIdAllowed('shogo_u-1_p-2', projectCaller, deps)).toBe(false)
  })

  test('a workspace runtime reaches any project of its own workspace', async () => {
    expect(await composioUserIdAllowed('shogo_u-1_ws-1_p-2', workspaceCaller, deps)).toBe(true)
    expect(await composioUserIdAllowed('shogo_u-1_p-2', workspaceCaller, deps)).toBe(true)
    expect(await composioUserIdAllowed('shogo_u-1_ws-1_p-9', workspaceCaller, deps)).toBe(false)
  })

  test('ids of another workspace are refused', async () => {
    expect(await composioUserIdAllowed('shogo_u-9_ws-9', projectCaller, deps)).toBe(false)
    expect(await composioUserIdAllowed('shogo_u-9_ws-9_p-1', projectCaller, deps)).toBe(false)
    expect(await composioUserIdAllowed('shogo_u-9_ws-9', workspaceCaller, deps)).toBe(false)
  })

  test('malformed ids and non-strings are refused', async () => {
    for (const id of [
      undefined,
      42,
      '',
      'ws-1',
      'shogo_',
      'shogo_u-1',
      'shogo_u-1_ws-1_p-1_extra',
      'shogo__ws-1',
      'shogo_u-1_ws-1,shogo_u-9_ws-9',
      'other_u-1_ws-1',
    ]) {
      expect(await composioUserIdAllowed(id, projectCaller, deps)).toBe(false)
    }
  })

  test('the server token reaches no Composio ids', async () => {
    const server = { projectId: 'system', workspaceId: 'system' }
    expect(await composioUserIdAllowed('shogo_u-1_system', server, deps)).toBe(false)
  })
})
