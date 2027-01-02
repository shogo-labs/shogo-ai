// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A webhook created with Zernio's API v2 signs and names things differently.
 * What matters here is that both formats end in the same event: same id (so the
 * two can overlap), same routing and the same fields for the inbox.
 */

import { createHmac } from 'node:crypto'
import { beforeEach, describe, expect, mock, test } from 'bun:test'

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111'
const EXTERNAL_ID = `ws_${WORKSPACE_ID}`
const profile = { id: 'prof_1', workspaceId: WORKSPACE_ID, externalId: EXTERNAL_ID, localWorkspaceId: '', zernioProfileId: 'zp_1' }

mock.module('../../../lib/prisma', () => ({
  prisma: {
    socialProfile: {
      findUnique: async ({ where }: any) =>
        where.externalId === EXTERNAL_ID || where.zernioProfileId === 'zp_1' ? profile : null,
    },
    socialAccount: { findUnique: async ({ where }: any) => (where.zernioAccountId === 'z_ig' ? { profile } : null) },
    socialAutomation: { findUnique: async ({ where }: any) => (where.zernioResourceId === 'au_1' ? { account: { profile } } : null) },
    socialPost: { findFirst: async ({ where }: any) => (where.zernioPostId === 'zpost_1' ? { targets: [{ account: { profile } }] } : null) },
  },
}))
mock.module('../inbox.service', () => ({ ingestSocialEvent: async () => ({ handled: true }) }))
mock.module('../../workspace-events', () => ({ emitWorkspaceEvent: async () => null }))

const routed: any[] = []
mock.module('../../../lib/home-region-route', () => ({
  routeToHomeRegion: async (_workspaceId: string, _path: string, body: any) => {
    routed.push(body)
    return { outcome: 'forwarded', data: { status: 200, body: { ok: true } } }
  },
}))

const { applySocialEvent, handleZernioWebhook } = await import('../webhooks')
const { verifyStandardWebhook } = await import('../zernio-webhook-v2')

const KEY = Buffer.from('a signing key of 32 bytes, more or less')
const SECRET = `whsec_${KEY.toString('base64')}`
const UUID = '3f2b8c1e-7d4a-4b9e-9a61-0c5d2e8f4a17'
const EVENT_ID = `evt_${UUID.replaceAll('-', '')}`

const signed = (rawBody: string, { key = KEY as Buffer | string, at = Date.now() } = {}) => {
  const timestamp = String(Math.floor(at / 1000))
  const signature = `v1,${createHmac('sha256', key).update(`${EVENT_ID}.${timestamp}.${rawBody}`).digest('base64')}`
  return { id: EVENT_ID, timestamp, signature }
}

const eventBody = (type: string, data: Record<string, unknown>) =>
  JSON.stringify({ id: EVENT_ID, type, apiVersion: 2, createdAt: '2026-12-30T09:38:36.126Z', data })

const deliver = async (type: string, data: Record<string, unknown>) => {
  const rawBody = eventBody(type, data)
  const res = await handleZernioWebhook({ rawBody, standard: signed(rawBody), secret: SECRET })
  return { res, event: routed.at(-1) }
}

const routing = { profile: { id: 'zp_1', externalId: EXTERNAL_ID }, account: { id: 'z_ig', platform: 'instagram', username: 'acme' } }

beforeEach(() => {
  routed.length = 0
})

describe('signature', () => {
  const body = eventBody('comment.received', { object: { id: 'c' } })
  const verify = (headers: any, secret = SECRET) => verifyStandardWebhook({ rawBody: body, headers, secret })

  test('accepts the key inside a whsec_ secret, plain text secrets, and one good signature among several', () => {
    expect(verify(signed(body))).toBe(true)
    expect(verify(signed(body, { key: 'my own secret' }), 'my own secret')).toBe(true)
    const headers = signed(body)
    expect(verify({ ...headers, signature: `v1,b2xk ${headers.signature}` })).toBe(true)
  })

  test('refuses another key, a changed id, a missing header and an old delivery', () => {
    expect(verify(signed(body, { key: 'other' }))).toBe(false)
    expect(verify({ ...signed(body), id: 'evt_other' })).toBe(false)
    expect(verify({ ...signed(body), timestamp: null })).toBe(false)
    expect(verify({ ...signed(body), timestamp: 'soon' })).toBe(false)
    expect(verify(signed(body, { at: Date.now() - 6 * 60_000 }))).toBe(false)
  })

  test('a bad signature is a 401, and a v1 signature does not rescue it', async () => {
    const signature = createHmac('sha256', SECRET).update(body).digest('hex')
    const res = await handleZernioWebhook({
      rawBody: body,
      signature,
      standard: { ...signed(body), signature: 'v1,bm8=' },
      secret: SECRET,
    })
    expect(res.status).toBe(401)
    expect(routed).toHaveLength(0)
  })
})

describe('the event the services get', () => {
  test('a comment', async () => {
    const { event } = await deliver('comment.received', {
      ...routing,
      post: { id: 'zpost_1', platformPostId: 'ig_1' },
      object: {
        id: 'z_ig:ig_1:c1',
        platformCommentId: 'c1',
        message: 'MERGE',
        createdTime: '2026-12-30T09:38:00.000Z',
        platform: 'instagram',
        from: { id: 'u1', username: 'ada', isOwner: false },
        url: 'https://ig.test/c1',
        parentId: null,
      },
    })
    expect(event).toMatchObject({
      eventId: UUID,
      type: 'comment.received',
      externalId: EXTERNAL_ID,
      account: { zernioAccountId: 'z_ig', platform: 'instagram', username: 'acme' },
      detail: {
        id: 'c1',
        text: 'MERGE',
        author: { id: 'u1', username: 'ada', isOwnAccount: false },
        postId: 'zpost_1',
        platformPostId: 'ig_1',
      },
    })
  })

  test('a message, with the ids the v1 event used', async () => {
    const object = { id: 'mid_1', conversationId: 'conv_1', platform: 'instagram', direction: 'outgoing', message: 'Yes', senderId: 'u9', senderName: 'Acme' }
    const { event } = await deliver('message.delivered', { ...routing, zernioMessageId: 'zm_1', conversation: { id: 'conv_1' }, object })
    expect(event.detail).toMatchObject({
      id: 'zm_1',
      platformMessageId: 'mid_1',
      conversationId: 'conv_1',
      text: 'Yes',
      direction: 'outgoing',
      sender: { id: 'u9', name: 'Acme' },
    })
  })

  test('a post, an account, a run and a new conversation find their workspace by the ids we stored', async () => {
    const post = await deliver('post.platform.failed', {
      object: {
        id: 'zpost_1',
        status: 'failed',
        profileId: 'zp_1',
        platforms: [{ accountId: 'z_ig', platform: 'instagram', status: 'failed', error: { message: 'No media', category: 'user_content' } }],
      },
    })
    expect(post.event).toMatchObject({ externalId: EXTERNAL_ID, detail: { _id: 'zpost_1', platforms: [{ status: 'failed', error: 'No media' }] } })

    const account = await deliver('account.disconnected', { object: { id: 'z_ig', platform: 'instagram', username: 'acme' } })
    expect(account.event).toMatchObject({ externalId: EXTERNAL_ID, account: { zernioAccountId: 'z_ig' } })

    const run = await deliver('workflow.run.completed', { object: { id: 'run_1', automationId: 'au_1', status: 'completed' } })
    expect(run.event).toMatchObject({ externalId: EXTERNAL_ID, detail: { id: 'run_1', automationId: 'au_1' } })

    const started = await deliver('conversation.started', { object: { id: 'conv_1', accountId: 'z_ig', platform: 'instagram' } })
    expect(started.event).toMatchObject({ externalId: EXTERNAL_ID, account: { zernioAccountId: 'z_ig' }, detail: { id: 'conv_1' } })
  })

  test('an event of an account we do not hold is accepted and dropped', async () => {
    const { res } = await deliver('account.connected', { object: { id: 'z_other', profileId: 'zp_other' } })
    expect(res).toEqual({ status: 200, body: { ok: true, ignored: 'no_profile' } })
    expect(routed).toHaveLength(0)
  })

  test('a body Zernio cut to its ids still names what it is about', async () => {
    const { res, event } = await deliver('message.received', {
      ...routing,
      zernioMessageId: 'zm_1',
      sender: { id: 'u1', name: 'Ada' },
      object: { id: 'mid_1', type: 'message', conversationId: 'conv_1', accountId: 'z_ig' },
    })
    expect(res.status).toBe(200)
    expect(event.detail).toMatchObject({ id: 'zm_1', conversationId: 'conv_1', direction: 'incoming', sender: { id: 'u1' } })
    expect(event.detail.text).toBeUndefined()

    const comment = await deliver('comment.received', {
      ...routing,
      post: { id: 'zpost_1', platformPostId: 'ig_1' },
      object: { id: 'z_ig:ig_1:c%3A1', type: 'comment' },
    })
    expect(comment.event.detail).toMatchObject({ id: 'c:1', platform: 'instagram', postId: 'zpost_1' })

    const post = await deliver('post.published', { object: { id: 'zpost_1', type: 'post' } })
    expect(post.event).toMatchObject({ externalId: EXTERNAL_ID, detail: { id: 'zpost_1', type: 'post' } })
    expect(post.event.detail.platforms).toBeUndefined()
  })

  test('a cut post that was deleted since is dropped, not redelivered', async () => {
    const original = { fetch: globalThis.fetch, key: process.env.ZERNIO_API_KEY }
    const apply = (status: number) => {
      globalThis.fetch = (async () => Response.json({ error: { code: 'x', message: 'x' } }, { status })) as unknown as typeof fetch
      return applySocialEvent({ workspaceId: WORKSPACE_ID, externalId: EXTERNAL_ID, eventId: 'e', type: 'post.published', detail: { id: 'zpost_1', type: 'post' } } as any)
    }
    process.env.ZERNIO_API_KEY = 'test'
    try {
      expect(await apply(404)).toEqual({ status: 200, body: { ok: true, ignored: 'unknown_post' } })
      expect(await apply(403).catch((err) => err.status)).toBe(403)
    } finally {
      globalThis.fetch = original.fetch
      if (original.key === undefined) delete process.env.ZERNIO_API_KEY
      else process.env.ZERNIO_API_KEY = original.key
    }
  })
})
