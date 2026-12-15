// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-731 — the reverse-lookup script maps an identifier produced for a user
 * or a workspace back to that id, and reports no match for an unknown value.
 */
import { describe, expect, mock, test } from 'bun:test'

process.env.AI_PROXY_SECRET = 'find-safety-identifier-test-secret'

mock.module('../prisma', () => ({ prisma: {} }))

const { findSafetyIdentifier } = await import('../../../scripts/find-safety-identifier')
const { openaiSafetyIdentifier, openaiSafetyIdentifierForSubject } = await import('../openai-safety-identifier')

const db = {
  user: { findMany: async () => [{ id: 'user-a' }, { id: 'user-b' }] },
  workspace: { findMany: async () => [{ id: 'ws-a' }, { id: 'ws-b' }] },
}

describe('findSafetyIdentifier', () => {
  test('maps a user identifier back to the user id', async () => {
    const sid = openaiSafetyIdentifier({ userId: 'user-b', workspaceId: 'ws-a' })
    expect(await findSafetyIdentifier(sid, db)).toEqual({
      kind: 'user',
      id: 'user-b',
      safetyIdentifier: sid,
    })
  })

  test('maps a workspace identifier back to the workspace id', async () => {
    const sid = openaiSafetyIdentifier({ workspaceId: 'ws-b' })
    expect(await findSafetyIdentifier(sid, db)).toEqual({
      kind: 'workspace',
      id: 'ws-b',
      safetyIdentifier: sid,
    })
  })

  test('returns null for an identifier that matches nothing', async () => {
    expect(await findSafetyIdentifier('sid_does-not-exist', db)).toBeNull()
  })

  test('the subject strings are the ones the proxy produces', () => {
    expect(openaiSafetyIdentifier({ userId: 'user-a', workspaceId: 'ws-a' })).toBe(
      openaiSafetyIdentifierForSubject('u:user-a'),
    )
    expect(openaiSafetyIdentifier({ workspaceId: 'ws-a' })).toBe(openaiSafetyIdentifierForSubject('w:ws-a'))
  })
})
