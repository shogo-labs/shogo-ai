// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The project menu's "Move to a cloud workspace…" link (SHO-678).
 *
 * The link is the only path from a project to Settings → Backup & export,
 * Move workspace, so the three things that matter are pinned here: when the
 * entry shows, where it goes, and what the screen preselects from it — without
 * starting anything.
 */

import { describe, expect, test } from 'bun:test'
import {
  parseWorkspaceMoveParams,
  projectMoveEntryHref,
  showsMoveProjectEntry,
} from '../workspace-move-deeplink'

describe('move-to-cloud project entry', () => {
  test('shows only on the desktop, signed in to cloud, on a workspace that lives here', () => {
    const base = { isDesktop: true, signedIn: true, activeWorkspaceIsCloud: false }
    expect(showsMoveProjectEntry(base)).toBe(true)

    expect(showsMoveProjectEntry({ ...base, isDesktop: false })).toBe(false)
    expect(showsMoveProjectEntry({ ...base, signedIn: false })).toBe(false)
    expect(showsMoveProjectEntry({ ...base, activeWorkspaceIsCloud: true })).toBe(false)
  })

  test('the href opens Backup & export on a desktop → cloud move into an existing workspace', () => {
    const href = projectMoveEntryHref('f669e78f-abc')
    expect(href).toBe(
      '/(app)/settings?tab=data&move=desktop_to_cloud&destination=existing&project=f669e78f-abc',
    )
    expect(parseWorkspaceMoveParams({ move: 'desktop_to_cloud', destination: 'existing', project: 'f669e78f-abc' })).toEqual({
      direction: 'desktop_to_cloud',
      destination: 'existing',
      projectIds: ['f669e78f-abc'],
    })
  })

  test('a project id is encoded, and the first value wins on a repeated param', () => {
    const href = projectMoveEntryHref('a/b c')
    expect(href).toContain('project=a%2Fb%20c')
    expect(parseWorkspaceMoveParams({ move: ['desktop_to_cloud', 'x'], project: ['p-1', 'p-2'] })).toMatchObject({
      direction: 'desktop_to_cloud',
      projectIds: ['p-1'],
    })
  })

  test('an ordinary Settings link preselects nothing', () => {
    expect(parseWorkspaceMoveParams({})).toBeUndefined()
    expect(parseWorkspaceMoveParams({ tab: 'data' })).toBeUndefined()
    expect(parseWorkspaceMoveParams({ move: 'nonsense' })).toBeUndefined()
    expect(parseWorkspaceMoveParams(undefined)).toBeUndefined()
  })

  test('an explicit destination wins over the default', () => {
    expect(parseWorkspaceMoveParams({ move: 'desktop_to_cloud', destination: 'new' })?.destination).toBe(
      'new',
    )
    expect(parseWorkspaceMoveParams({ move: 'desktop_to_cloud' })?.destination).toBe('existing')
    expect(parseWorkspaceMoveParams({ move: 'cloud_to_desktop' })?.direction).toBe('cloud_to_desktop')
  })
})
