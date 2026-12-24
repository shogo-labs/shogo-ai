// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-708 acceptance wiring: the page a turn came from reaches the conversions.
 *
 * `event_source_url` is resolved once, in the route, because the route is the
 * only place the request exists — and a unit test of the helper cannot see
 * whether either chat route actually calls it. Missing it is silent: Meta
 * accepts the event and simply has no page for it, which is the state the card
 * was filed about.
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

const ROUTES = ['../../routes/project-chat.ts', '../../routes/workspace-chat.ts']

describe('both chat routes resolve the source page', () => {
  test('each passes the body pageUrl and the Referer to the helper', () => {
    for (const route of ROUTES) {
      const source = read(route)
      expect(source).toContain('resolveConversionSourceUrl({')
      const call = slice(source, 'persistUserMessageForTurn(', 'persistedUserMessage')
      expect(call).toContain('sourceUrl: resolveConversionSourceUrl({')
      expect(call).toContain('pageUrl:')
      expect(call).toContain("referer: c.req.header('referer')")
    }
  })

  test('the insert point forwards it to the conversions', () => {
    const insertPoint = read('../../services/chat-user-message.ts')
    expect(insertPoint).toContain('sourceUrl: options.sourceUrl ?? null')
    expect(insertPoint).toContain("body.messageOrigin === 'auto' ? 'auto' : 'typed'")
  })
})

describe('the three events all read the page they are given', () => {
  test('Activated, Engaged and Returned each build the event with sourceUrl', () => {
    for (const reporter of ['../activated-event.ts', '../engagement-events.ts']) {
      expect(read(reporter)).toContain('sourceUrl: input.sourceUrl ?? null')
    }
  })

  test('the event ids live beside the one already shipped', () => {
    const shared = read('../../../../../packages/shared-app/src/lib/conversion-events.ts')
    expect(shared).toContain('export function activatedEventId(')
    expect(shared).toContain('export function engagedEventId(')
    expect(shared).toContain('export function returnedEventId(')
  })
})
