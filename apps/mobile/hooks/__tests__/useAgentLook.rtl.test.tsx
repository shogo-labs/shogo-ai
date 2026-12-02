// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * An agent's buddy reaches the screens that draw it.
 *
 * The app keeps agent looks in a module store (`agentLooks` in `useTeamChat`),
 * filled by the mentionables fetch and updated optimistically when someone
 * picks a preset. Each entry is a preset id, which is what `useAgentLook` has to
 * resolve — passing ids through `resolveAgentLook` while it only understood the
 * old accessory shape made every saved look fall back to the preset seeded from
 * the project id, so a pick saved fine and then never showed (SHO-628 QA).
 */
import { afterEach, describe, expect, mock, test } from 'bun:test'
import { cleanup, renderHook } from '@testing-library/react'
import { seededBuddyPreset } from '@shogo/shared-app/buddy-look'

const SAVED = 'wizard'
/** The wire shape mentionables answers with: the preset plus its accessories. */
const WIRE = {
  preset: SAVED,
  topper: 'wizard',
  face: 'classic',
  tail: 'none',
  eyewear: 'nerd',
  neck: 'none',
  bolts: false,
  blush: true,
  color: null,
  finish: 'classic',
}

const realApi = await import('../../lib/team-chat-api')
mock.module('../../lib/team-chat-api', () => ({
  ...realApi,
  teamChatApi: () => ({
    mentionables: async () => ({
      people: [],
      agents: [
        { key: 'p:p1', projectId: 'p1', name: 'Agent One', description: null, image: null, buddyLook: WIRE, boards: true },
        { key: 'p:p2', projectId: 'p2', name: 'Agent Two', description: null, image: null, buddyLook: null, boards: true },
      ],
    }),
  }),
}))

const { useAgentLook } = await import('../useTeamChat')

const settle = () => new Promise((resolve) => setTimeout(resolve, 100))

afterEach(cleanup)

describe('useAgentLook', () => {
  test('a preset saved on the agent shows after the mentionables fetch', async () => {
    const { result } = renderHook(() => useAgentLook('w-buddy-fetch', 'p1'))
    await settle()
    expect(result.current).toBe(SAVED)
  })

  test('an agent nobody has customised keeps its seeded preset', async () => {
    const { result } = renderHook(() => useAgentLook('w-buddy-seeded', 'p2'))
    await settle()
    expect(result.current).toBe(seededBuddyPreset('p2'))
  })

})
