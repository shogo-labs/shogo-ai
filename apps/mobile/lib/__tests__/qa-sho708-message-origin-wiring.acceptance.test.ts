// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-708 acceptance wiring: who may call a message `auto`.
 *
 * `messageOrigin: 'auto'` suppresses `Activated`, `Engaged` and `Returned` for
 * that turn, so it is only ever the app's own words — the onboarding build brief
 * and the marketplace install message. Every other producer on the way into
 * `ChatPanel` is the person, and it is exactly the kind of thing a later
 * refactor drops silently: an event that stops being sent (or one that starts
 * counting the app's own messages again) measures nothing and no unit goes red.
 *
 * So this pins the plumbing by reading narrow slices of the real files: the app
 * owns two `auto` writers, the person's own composer owns none, and each hop
 * from a route into `ChatPanel` carries the param.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8')

/** The text between `start` and the next `end` after it, asserting both exist. */
function slice(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  expect(from).toBeGreaterThan(-1)
  const to = source.indexOf(end, from + start.length)
  expect(to).toBeGreaterThan(from)
  return source.slice(from, to)
}

const onboarding = read('../../components/onboarding/cloud/CloudOnboarding.tsx')
const home = read('../../app/(app)/index.tsx')
const panel = read('../../components/chat/ChatPanel.tsx')

describe('the app may only mark its own two messages auto', () => {
  test('the onboarding build brief is auto', () => {
    const branch = slice(onboarding, 'initialMessage: buildBuildBriefMessage(prompt)', '} as any')
    expect(branch).toContain("initialMessageOrigin: 'auto'")
  })

  test('the marketplace install message is auto', () => {
    const branch = slice(home, 'initialMessage: onboardingMessage', 'showIntegrations')
    expect(branch).toContain("initialMessageOrigin: 'auto'")
  })

  test('the home composer prompt is the person, so it is typed', () => {
    const branch = slice(home, 'initialMessage: text,', '} as any')
    expect(branch).not.toContain('initialMessageOrigin')
  })
})

describe('the origin survives every hop into ChatPanel', () => {
  const hops: Array<[string, string]> = [
    ['../../app/(app)/agent.tsx', 'initialMessageOrigin'],
    ['../../app/(app)/project-chat/[id].tsx', 'initialMessageOrigin'],
    ['../../app/(app)/projects/[id]/_layout.tsx', 'initialMessageOrigin'],
    ['../../components/project/ProjectChatView.tsx', 'initialMessageOrigin'],
    ['../../components/workspace/WorkspaceAgentChatScreen.tsx', 'initialMessageOrigin'],
  ]

  test('every route in the chain reads and forwards it', () => {
    for (const [file, marker] of hops) {
      const source = read(file)
      // At least a prop declaration and a pass-through, i.e. two occurrences.
      expect(source.split(marker).length - 1).toBeGreaterThanOrEqual(2)
    }
  })

  test('ChatPanel hands it to the auto-send, and the send body carries it', () => {
    expect(panel).toContain('initialMessageOrigin?: MessageOrigin')
    expect(panel).toContain(
      'handleSendMessage(initialMessage, initialFiles, undefined, undefined, initialMessageOrigin)',
    )
    // The typed send path and the queued rows both pass it on, so an auto turn
    // queued behind a booting runtime is still auto when it finally goes out.
    expect(panel).toContain('messageOrigin ? { messageOrigin } : undefined')
    expect(panel).toContain('buildQueuedBody(trimmedContent, perMsgModel, references, messageOrigin)')
  })
})
