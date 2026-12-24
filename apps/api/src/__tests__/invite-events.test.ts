// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// Invite analytics: invite_sent / invite_link_created / invite_accepted are
// captured server-side, keyed by the user id the app identifies PostHog with.
// PostHog is reached through a mocked fetch; Loops is a no-op outside
// production, so nothing here leaves the process.

import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test'
import { withPrismaExports } from './helpers/prisma-mock-exports'

mock.module('../lib/prisma', () => withPrismaExports({ prisma: {} }))

const { inviteEventProperties, captureProductEvent, INVITE_EVENTS } = await import('../lib/product-events')
const { invitationHooks } = await import('../generated/invitation.hooks')
const { inviteLinkAcceptRoutes } = await import('../routes/invite-link-accept')

interface Capture {
  url: string
  body: { api_key: string; event: string; distinct_id: string; properties: Record<string, unknown> }
}

const realFetch = globalThis.fetch
let captures: Capture[]
let posthogStatus: number | 'throw'

beforeEach(() => {
  captures = []
  posthogStatus = 200
  process.env.POSTHOG_API_KEY = 'phc_test_key'
  process.env.POSTHOG_HOST = 'https://ph.example.test/'
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input)
    if (url.startsWith('https://ph.example.test')) {
      if (posthogStatus === 'throw') throw new Error('network down')
      captures.push({ url, body: JSON.parse(init.body) })
      return new Response('{}', { status: posthogStatus })
    }
    return new Response('{}', { status: 200 })
  }) as typeof fetch
})

afterEach(() => {
  globalThis.fetch = realFetch
  delete process.env.POSTHOG_API_KEY
  delete process.env.POSTHOG_HOST
})

/** The call sites fire and forget, so give the capture a moment to land. */
async function settle(count: number): Promise<void> {
  for (let i = 0; i < 50 && captures.length < count; i++) await new Promise((r) => setTimeout(r, 5))
}

describe('product-events', () => {
  test('captures to PostHog with the user id as distinct_id', async () => {
    await captureProductEvent('user-1', INVITE_EVENTS.SENT, { method: 'email', scope: 'workspace' })

    expect(captures).toHaveLength(1)
    expect(captures[0].url).toBe('https://ph.example.test/capture/')
    expect(captures[0].body).toMatchObject({
      api_key: 'phc_test_key',
      event: 'invite_sent',
      distinct_id: 'user-1',
      properties: { method: 'email', scope: 'workspace', $lib: 'shogo-api' },
    })
  })

  test('sends nothing without POSTHOG_API_KEY or without a user', async () => {
    await captureProductEvent(null, INVITE_EVENTS.SENT, { method: 'email' })
    delete process.env.POSTHOG_API_KEY
    await captureProductEvent('user-1', INVITE_EVENTS.SENT, { method: 'email' })
    expect(captures).toHaveLength(0)
  })

  test('a PostHog error or outage never throws into the request', async () => {
    posthogStatus = 500
    await expect(captureProductEvent('user-1', INVITE_EVENTS.SENT, { method: 'email' })).resolves.toBeUndefined()
    posthogStatus = 'throw'
    await expect(captureProductEvent('user-1', INVITE_EVENTS.SENT, { method: 'email' })).resolves.toBeUndefined()
  })

  test('properties: scope follows projectId, empty values are dropped', () => {
    expect(inviteEventProperties({ method: 'link', workspaceId: 'ws', projectId: null, role: 'member', emailed: false })).toEqual({
      method: 'link',
      scope: 'workspace',
      workspace_id: 'ws',
      role: 'member',
      emailed: false,
    })
    expect(inviteEventProperties({ method: 'direct', workspaceId: 'ws', projectId: 'p1' }).scope).toBe('project')
  })
})

describe('invite call sites', () => {
  const quietPrisma = {
    workspace: { findUnique: async () => null },
    project: { findUnique: async () => null },
    user: { findUnique: async () => null },
    notification: { updateMany: async () => ({ count: 0 }) },
  }

  test('an email invitation fires invite_sent from the inviter', async () => {
    await invitationHooks.afterCreate!(
      { id: 'inv-1', email: 'a@b.co', role: 'member', workspaceId: 'ws-1', projectId: null, invitedBy: 'inviter-1' } as any,
      { body: {}, params: {}, query: {}, userId: 'inviter-1', prisma: quietPrisma },
    )
    await settle(1)

    expect(captures.map((c) => [c.body.event, c.body.distinct_id])).toEqual([['invite_sent', 'inviter-1']])
    expect(captures[0].body.properties).toMatchObject({
      method: 'email',
      scope: 'workspace',
      workspace_id: 'ws-1',
      invitation_id: 'inv-1',
    })
  })

  test('accepting an email invitation fires invite_accepted from the invitee', async () => {
    await invitationHooks.afterUpdate!(
      { id: 'inv-1', email: 'a@b.co', role: 'member', status: 'accepted', workspaceId: 'ws-1', projectId: null, invitedBy: 'inviter-1' } as any,
      { body: {}, params: {}, query: {}, userId: 'invitee-1', prisma: quietPrisma },
    )
    await settle(1)

    expect(captures.map((c) => [c.body.event, c.body.distinct_id])).toEqual([['invite_accepted', 'invitee-1']])
    expect(captures[0].body.properties).toMatchObject({ method: 'email', invited_by: 'inviter-1' })
  })

  test('declining an invitation fires nothing', async () => {
    await invitationHooks.afterUpdate!(
      { id: 'inv-1', status: 'declined', workspaceId: 'ws-1', projectId: null, invitedBy: 'inviter-1' } as any,
      { body: {}, params: {}, query: {}, userId: 'invitee-1', prisma: quietPrisma },
    )
    await settle(1)
    expect(captures).toHaveLength(0)
  })

  function linkDb(existingMember: unknown = null) {
    return {
      inviteLink: {
        findUnique: async () => ({
          id: 'link-1', token: 'tok', enabled: true, expiresAt: null,
          projectId: 'proj-1', workspaceId: null, role: 'member', createdBy: 'creator-1',
        }),
        update: async () => ({}),
      },
      project: { findUnique: async () => ({ workspaceId: 'ws-1' }) },
      member: {
        findFirst: async () => existingMember,
        create: async ({ data }: any) => ({ id: 'm-1', ...data }),
      },
    }
  }

  test('joining through an invite link fires invite_accepted with the link creator', async () => {
    const app = inviteLinkAcceptRoutes({ resolveUserId: () => 'joiner-1', prisma: linkDb() })
    const res = await app.request('/invite-links/tok/accept', { method: 'POST' })
    expect(res.status).toBe(200)
    await settle(1)

    expect(captures.map((c) => [c.body.event, c.body.distinct_id])).toEqual([['invite_accepted', 'joiner-1']])
    expect(captures[0].body.properties).toMatchObject({
      method: 'link',
      scope: 'project',
      project_id: 'proj-1',
      invite_link_id: 'link-1',
      invited_by: 'creator-1',
    })
  })

  test('opening a link you already belong to is not an accept', async () => {
    const app = inviteLinkAcceptRoutes({ resolveUserId: () => 'joiner-1', prisma: linkDb({ id: 'm-0' }) })
    const res = await app.request('/invite-links/tok/accept', { method: 'POST' })
    expect(res.status).toBe(200)
    await settle(1)
    expect(captures).toHaveLength(0)
  })
})
