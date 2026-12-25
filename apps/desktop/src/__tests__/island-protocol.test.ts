// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.

import { describe, expect, test } from 'bun:test'
import {
  BUDDY_EYEWEAR_IDS,
  BUDDY_FACE_IDS,
  BUDDY_PRESET_LOOKS,
  BUDDY_TOPPER_IDS,
  normalizeBuddyLook,
  presetIdForLook,
} from '../../../../packages/shared-app/src/buddy-look'
import { BUDDY_PRESET_IDS } from '../../../../packages/shared-app/src/buddy-assets'
import {
  ISLAND_BUDDY_PRESETS,
  ISLAND_MAX_PARAM_CHARS,
  ISLAND_WORKSPACE_AGENT_PROJECT_ID,
  mergeIslandSnapshots,
  parseIslandAction,
  parseIslandConfigPatch,
  parseIslandSnapshot,
  pendingRequestsToAutoExpand,
  type IslandSnapshot,
} from '../island-protocol'

function session(projectId: string, sessionId: string, extra: Record<string, unknown> = {}) {
  return { projectId, sessionId, projectName: projectId, title: sessionId, status: 'idle' as const, ...extra }
}

describe('parseIslandAction', () => {
  test('accepts a well-formed send with file refs', () => {
    expect(
      parseIslandAction({
        type: 'send',
        target: { kind: 'session', projectId: 'p1', sessionId: 's1' },
        text: 'hi',
        files: [{ path: '/tmp/a.txt', name: 'a.txt', type: 'text/plain' }],
      }),
    ).toEqual({
      type: 'send',
      target: { kind: 'session', projectId: 'p1', sessionId: 's1' },
      text: 'hi',
      files: [{ path: '/tmp/a.txt', name: 'a.txt', type: 'text/plain' }],
    })
  })

  test('rejects empty sends, unknown decisions, and malformed targets', () => {
    expect(parseIslandAction({ type: 'send', target: { kind: 'new', projectId: 'p1' }, text: '  ' })).toBeNull()
    expect(parseIslandAction({ type: 'permission', requestId: 'r1', decision: 'maybe' })).toBeNull()
    expect(parseIslandAction({ type: 'open', projectId: 'p1' })).toBeNull()
    expect(parseIslandAction({ type: 'send', target: { kind: 'session', projectId: 'p1' }, text: 'x' })).toBeNull()
    expect(parseIslandAction('open')).toBeNull()
  })

  test('keeps an already-uploaded file reference, and only as a pair (SHO-627)', () => {
    const base = { type: 'send', target: { kind: 'new', projectId: 'p1' }, text: 'hi' }
    expect(
      parseIslandAction({
        ...base,
        files: [
          {
            path: '/tmp/a.bin',
            name: 'a.bin',
            type: 'application/octet-stream',
            savedPath: 'files/a.bin',
            url: 'http://agent.test/agent/workspace/download/files/a.bin',
          },
        ],
      }),
    ).toEqual({
      type: 'send',
      target: { kind: 'new', projectId: 'p1' },
      text: 'hi',
      files: [
        {
          path: '/tmp/a.bin',
          name: 'a.bin',
          type: 'application/octet-stream',
          savedPath: 'files/a.bin',
          url: 'http://agent.test/agent/workspace/download/files/a.bin',
        },
      ],
    })

    // Half a reference is no reference: the file would be read again instead.
    const [half] = (parseIslandAction({
      ...base,
      files: [{ path: '/tmp/a.bin', name: 'a.bin', type: '', savedPath: 'files/a.bin' }],
    }) as { files: Array<Record<string, unknown>> }).files
    expect(half).toEqual({ path: '/tmp/a.bin', name: 'a.bin', type: '' })
  })

  test('parses stop and plan decisions', () => {
    expect(parseIslandAction({ type: 'stop', projectId: 'p1', sessionId: 's1' })).toEqual({
      type: 'stop',
      projectId: 'p1',
      sessionId: 's1',
    })
    expect(parseIslandAction({ type: 'plan', projectId: 'p1', sessionId: 's1', decision: 'build', modelId: 'm' })).toEqual({
      type: 'plan',
      projectId: 'p1',
      sessionId: 's1',
      decision: 'build',
      modelId: 'm',
    })
    expect(
      parseIslandAction({ type: 'plan', projectId: 'p1', sessionId: 's1', decision: 'feedback', text: ' tweak ' }),
    ).toEqual({ type: 'plan', projectId: 'p1', sessionId: 's1', decision: 'feedback', text: 'tweak' })
    expect(parseIslandAction({ type: 'plan', projectId: 'p1', sessionId: 's1', decision: 'feedback', text: ' ' })).toBeNull()
    expect(parseIslandAction({ type: 'plan', projectId: 'p1', sessionId: 's1', decision: 'ship' })).toBeNull()
  })

  test('only navigates to in-app paths', () => {
    expect(parseIslandAction({ type: 'navigate', path: '/billing' })).toEqual({ type: 'navigate', path: '/billing' })
    expect(parseIslandAction({ type: 'navigate', path: '//evil.example' })).toBeNull()
    expect(parseIslandAction({ type: 'navigate', path: 'https://evil.example' })).toBeNull()
  })

  test('accepts show-app', () => {
    expect(parseIslandAction({ type: 'show-app' })).toEqual({ type: 'show-app' })
  })
})

describe('parseIslandSnapshot', () => {
  test('drops invalid sessions and routes option-less questions to the app', () => {
    const parsed = parseIslandSnapshot({
      sessions: [
        session('p1', 's1', {
          status: 'bogus',
          pending: { kind: 'question', request: { id: 'q1', prompt: 'Pick', options: [] } },
        }),
        { projectId: 'p1' },
      ],
      recentProjects: [{ projectId: 'p1', name: 'One' }, { name: 'missing id' }],
    })
    expect(parsed.sessions).toHaveLength(1)
    expect(parsed.sessions[0].status).toBe('idle')
    expect(parsed.sessions[0].pending).toEqual({
      kind: 'question',
      request: { id: 'q1', prompt: 'Pick', options: [], answerInApp: true },
    })
    expect(parsed.recentProjects).toEqual([{ projectId: 'p1', name: 'One' }])
  })

  test('caps large permission params and keeps plans, activity, and focus', () => {
    const parsed = parseIslandSnapshot({
      focusedSessionKey: 'p1:s1',
      sessions: [
        session('p1', 's1', {
          lastActivityAt: 42,
          pending: {
            kind: 'permission',
            request: { id: 'r1', toolName: 'write_file', category: 'file_write', params: { content: 'x'.repeat(ISLAND_MAX_PARAM_CHARS + 5), path: 'a.ts' } },
          },
          pendingPlan: { name: 'Plan', overview: 'Do it', plan: '# Steps', todos: [{ id: 't1', content: 'One' }, { content: '' }] },
        }),
      ],
    })
    const [s] = parsed.sessions
    expect(parsed.focusedSessionKey).toBe('p1:s1')
    expect(s.lastActivityAt).toBe(42)
    expect(s.pending?.kind).toBe('permission')
    if (s.pending?.kind !== 'permission') throw new Error('expected permission')
    expect(s.pending.request.category).toBe('file_write')
    expect(s.pending.request.paramsTruncated).toBe(true)
    expect((s.pending.request.params.content as string).length).toBe(ISLAND_MAX_PARAM_CHARS)
    expect(s.pending.request.params.path).toBe('a.ts')
    expect(s.pendingPlan).toEqual({ name: 'Plan', overview: 'Do it', plan: '# Steps', todos: [{ id: 't1', content: 'One' }] })
  })

  test('drops empty plans', () => {
    const parsed = parseIslandSnapshot({ sessions: [session('p1', 's1', { pendingPlan: { name: 'Empty' } })] })
    expect(parsed.sessions[0].pendingPlan).toBeUndefined()
  })

  test('keeps a valid buddy preset and drops an unknown one', () => {
    for (const preset of BUDDY_PRESET_IDS) {
      expect(parseIslandSnapshot({ sessions: [], buddyPreset: preset }).buddyPreset).toBe(preset)
      expect(parseIslandSnapshot({ sessions: [], buddyPreset: { preset } }).buddyPreset).toBe(preset)
    }
    expect(parseIslandSnapshot({ sessions: [], buddyPreset: 'terminal' }).buddyPreset).toBeUndefined()
    expect(parseIslandSnapshot({ sessions: [], buddyPreset: { preset: 'terminal' } }).buddyPreset).toBeUndefined()
    expect(parseIslandSnapshot({ sessions: [], buddyPreset: 7 }).buddyPreset).toBeUndefined()
  })

  test('a preset from a newer build is dropped here, and the island then draws classic', () => {
    // The other direction of the version skew: a window that knows a preset this
    // build does not. The snapshot parse drops the id, and the renderer's
    // `normalizeBuddyLook` turns that gap into classic instead of nothing.
    const parsed = parseIslandSnapshot({ sessions: [], buddyPreset: { preset: 'namam' } })
    expect(parsed.buddyPreset).toBeUndefined()
    expect(normalizeBuddyLook(parsed.buddyPreset)).toBe('classic')
    // `tilak` is the newest id, and both spellings of it survive.
    expect(parseIslandSnapshot({ sessions: [], buddyPreset: { preset: 'tilak' } }).buddyPreset).toBe('tilak')
    expect(parseIslandSnapshot({ sessions: [], buddyPreset: 'tilak' }).buddyPreset).toBe('tilak')
  })

  test('maps the old accessory payload from a window that has not updated', () => {
    const fox = { topper: 'fox', face: 'classic', tail: 'fox', eyewear: 'none', neck: 'none', bolts: false, blush: true, color: null, finish: 'classic' }
    expect(parseIslandSnapshot({ sessions: [], buddyLook: fox }).buddyPreset).toBe('fox')
    expect(
      parseIslandSnapshot({ sessions: [], buddyLook: { topper: 'ears', face: 'screen', bolts: false, blush: false } }).buddyPreset,
    ).toBe('kitty')
    expect(parseIslandSnapshot({ sessions: [], buddyLook: null }).buddyPreset).toBeUndefined()
  })

  // The desktop build can't import outside src/, so it keeps its own copy.
  test('buddy presets match the shared set', () => {
    expect([...ISLAND_BUDDY_PRESETS]).toEqual([...BUDDY_PRESET_IDS])
  })

  test('the legacy mapping agrees with the shared one', () => {
    for (const entry of BUDDY_PRESET_LOOKS) {
      expect(parseIslandSnapshot({ sessions: [], buddyLook: entry.look }).buddyPreset).toBe(presetIdForLook(entry.look))
    }
    for (const topper of BUDDY_TOPPER_IDS) {
      for (const face of BUDDY_FACE_IDS) {
        for (const eyewear of BUDDY_EYEWEAR_IDS) {
          const look = { topper, face, eyewear, tail: 'none', neck: 'none', bolts: false, blush: true, color: null, finish: 'classic' }
          expect(parseIslandSnapshot({ sessions: [], buddyLook: look }).buddyPreset).toBe(presetIdForLook(look))
        }
      }
    }
  })
})

describe('mergeIslandSnapshots', () => {
  test('keeps every window and prefers the most recently updated duplicate', () => {
    const older: IslandSnapshot = {
      sessions: [session('p1', 's1', { title: 'stale' }), session('p2', 's2')],
      recentProjects: [{ projectId: 'p1', name: 'One' }, { projectId: 'p2', name: 'Two' }],
      updatedAt: 1,
    }
    const newer: IslandSnapshot = {
      sessions: [session('p1', 's1', { title: 'fresh' })],
      recentProjects: [{ projectId: 'p1', name: 'One' }],
      updatedAt: 2,
    }
    const merged = mergeIslandSnapshots([older, newer])
    expect(merged.sessions.map((s) => `${s.sessionId}:${s.title}`)).toEqual(['s1:fresh', 's2:s2'])
    expect(merged.recentProjects.map((p) => p.projectId)).toEqual(['p1', 'p2'])
    expect(merged.updatedAt).toBe(2)
  })

  test('takes the buddy preset from the most recently updated window that has one', () => {
    const older: IslandSnapshot = { sessions: [], recentProjects: [], buddyPreset: 'kitty', updatedAt: 1 }
    const newer: IslandSnapshot = { sessions: [], recentProjects: [], buddyPreset: 'visor-bot', updatedAt: 2 }
    const bare: IslandSnapshot = { sessions: [], recentProjects: [], updatedAt: 3 }
    expect(mergeIslandSnapshots([older, newer, bare]).buddyPreset).toBe('visor-bot')
  })

  test("keeps only the focused window's focused session", () => {
    const background: IslandSnapshot = { sessions: [], recentProjects: [], focusedSessionKey: 'p1:s1', updatedAt: 5 }
    const focused: IslandSnapshot = { sessions: [], recentProjects: [], focusedSessionKey: 'p2:s2', updatedAt: 1 }
    expect(mergeIslandSnapshots([background, focused]).focusedSessionKey).toBeUndefined()
    expect(mergeIslandSnapshots([background, focused], focused).focusedSessionKey).toBe('p2:s2')
  })

  test('accepts a workspace-agent session without listing it as a project', () => {
    const snapshot: IslandSnapshot = {
      sessions: [session(ISLAND_WORKSPACE_AGENT_PROJECT_ID, 'ws-1', { projectName: 'Shogo' }), session('p1', 's1')],
      recentProjects: [{ projectId: ISLAND_WORKSPACE_AGENT_PROJECT_ID, name: 'Shogo' }, { projectId: 'p1', name: 'One' }],
      focusedSessionKey: `${ISLAND_WORKSPACE_AGENT_PROJECT_ID}:ws-1`,
      updatedAt: 1,
    }
    const parsed = parseIslandSnapshot(snapshot)
    expect(parsed.sessions.map((s) => s.sessionId)).toEqual(['ws-1', 's1'])
    expect(mergeIslandSnapshots([parsed], parsed).recentProjects.map((p) => p.projectId)).toEqual(['p1'])
  })
})

describe('pendingRequestsToAutoExpand', () => {
  const pending = (id: string) => ({ pending: { kind: 'question', request: { id } } })
  const snap = (focusedSessionKey?: string): IslandSnapshot => ({
    sessions: [session('p1', 's1', pending('r1')), session('p2', 's2', pending('r2'))] as IslandSnapshot['sessions'],
    recentProjects: [],
    ...(focusedSessionKey ? { focusedSessionKey } : {}),
    updatedAt: 1,
  })

  test('suppresses a request in the focused session', () => {
    const decision = pendingRequestsToAutoExpand(snap('p1:s1'), new Set())
    expect(decision.suppressed).toEqual(['r1'])
    expect(decision.expand).toBe('r2')
    expect(pendingRequestsToAutoExpand({ ...snap('p1:s1'), sessions: [snap().sessions[0]] }, new Set())).toEqual({
      expand: null,
      suppressed: ['r1'],
    })
  })

  test('expands for a request in a session that is not focused', () => {
    expect(pendingRequestsToAutoExpand(snap('p3:s3'), new Set())).toEqual({ expand: 'r1', suppressed: [] })
  })

  test('expands when nothing is focused', () => {
    expect(pendingRequestsToAutoExpand(snap(), new Set())).toEqual({ expand: 'r1', suppressed: [] })
  })

  test('ignores requests that were already seen', () => {
    expect(pendingRequestsToAutoExpand(snap(), new Set(['r1', 'r2']))).toEqual({ expand: null, suppressed: [] })
  })
})

describe('parseIslandConfigPatch', () => {
  test('accepts known fields and trims the shortcut', () => {
    expect(parseIslandConfigPatch({ enabled: false, shortcut: '  Alt+Space ' })).toEqual({
      ok: true,
      patch: { enabled: false, shortcut: 'Alt+Space' },
    })
  })

  test('rejects wrong types and blank shortcuts', () => {
    expect(parseIslandConfigPatch({ autoHide: 'yes' }).ok).toBe(false)
    expect(parseIslandConfigPatch({ shortcut: '   ' }).ok).toBe(false)
    expect(parseIslandConfigPatch(null).ok).toBe(false)
  })

  test('validates sound settings', () => {
    expect(parseIslandConfigPatch({ sounds: false, soundVolume: 0.25 })).toEqual({
      ok: true,
      patch: { sounds: false, soundVolume: 0.25 },
    })
    expect(parseIslandConfigPatch({ soundVolume: 2 }).ok).toBe(false)
    expect(parseIslandConfigPatch({ soundVolume: Number.NaN }).ok).toBe(false)
    expect(parseIslandConfigPatch({ sounds: 'on' }).ok).toBe(false)
  })

  test('ignores unknown fields', () => {
    expect(parseIslandConfigPatch({ enabled: true, extra: 1 })).toEqual({ ok: true, patch: { enabled: true } })
  })
})
