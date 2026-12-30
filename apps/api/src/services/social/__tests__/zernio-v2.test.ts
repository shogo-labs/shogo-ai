// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The services and the desktop relay name an operation once; these cases say
 * which API v2 call each one becomes, and that the answer still has the fields
 * the callers read.
 */

import { describe, expect, test } from 'bun:test'
import { SocialError, type ZernioRequest } from '../client'
import { commentAutomationToV2, onePerAdsLogin, requestZernioV2 } from '../zernio-v2'

const ACCOUNT = '64f0c2a1b9e4d30012ab34cd'
const POST = '64f0c2a1b9e4d30012ab34ce'

type Answer = unknown | ((req: ZernioRequest) => unknown)

/** Answers `METHOD /path` from `answers`; a list is used up one call at a time, its last item repeating. */
function zernio(answers: Record<string, Answer | Answer[]>) {
  const calls: ZernioRequest[] = []
  const send = async (req: ZernioRequest) => {
    calls.push(req)
    const key = `${req.method} ${req.path}`
    if (!(key in answers)) throw new SocialError(404, 'not_found', `unexpected ${key}`)
    const listed = answers[key]
    const answer = Array.isArray(listed) ? (listed.length > 1 ? listed.shift() : listed[0]) : listed
    if (answer instanceof Error) throw answer
    return (typeof answer === 'function' ? answer(req) : answer) as any
  }
  const run = (req: ZernioRequest) => requestZernioV2<any>(req, send)
  return { calls, run }
}

const page = (data: unknown[], nextCursor?: string) => ({
  data,
  pagination: { nextCursor: nextCursor ?? null, hasMore: !!nextCursor },
})

const failure = (run: Promise<unknown>): Promise<SocialError> => run.then(() => Promise.reject(new Error('did not fail')), (err) => err)

describe('every write carries an Idempotency-Key', () => {
  test('the caller’s key is sent, and one is made up when there is none', async () => {
    const { calls, run } = zernio({ 'POST /profiles': { id: 'p1', name: 'Acme' } })
    await run({ method: 'POST', path: '/profiles', body: { name: 'Acme' }, idempotencyKey: 'mine' })
    await run({ method: 'POST', path: '/profiles', body: { name: 'Acme' } })
    expect(calls[0]!.idempotencyKey).toBe('mine')
    expect(calls[1]!.idempotencyKey).toMatch(/^[0-9a-f-]{36}$/)
  })
})

describe('profiles and accounts', () => {
  test('a profile answers with `_id` and its wrapper', async () => {
    const { run } = zernio({ 'POST /profiles': { id: 'p1', name: 'Acme' } })
    expect(await run({ method: 'POST', path: '/profiles', body: { name: 'Acme' } })).toMatchObject({
      _id: 'p1',
      profile: { _id: 'p1', name: 'Acme' },
    })
  })

  test('the account list follows every cursor', async () => {
    const { calls, run } = zernio({
      'GET /accounts': [page([{ id: 'a1', platform: 'tiktok' }], 'next'), page([{ id: 'a2', platform: 'threads' }])],
    })
    const { accounts } = await run({ method: 'GET', path: '/accounts', query: { profileId: 'p1' } })
    expect(accounts.map((account: any) => account._id)).toEqual(['a1', 'a2'])
    expect(calls[1]!.query).toMatchObject({ profileId: 'p1', cursor: 'next' })
  })

  test('an account that needs a new sign-in says so', async () => {
    const { run } = zernio({
      'GET /accounts': page([
        { id: 'ok', status: 'connected', needsReconnection: false },
        { id: 'expired', status: 'connected', needsReconnection: true },
        { id: 'gone', status: 'disconnected', needsReconnection: false },
      ]),
    })
    const { accounts } = await run({ method: 'GET', path: '/accounts' })
    expect(accounts.map((account: any) => [account.needsReconnect, account.tokenHealthy])).toEqual([
      [false, true],
      [true, false],
      [true, false],
    ])
  })

  test('an ads login is one account, whatever number of ad accounts it reaches', () => {
    const row = (id: string, createdAt: string, more = {}) => ({ id, createdAt, profileId: 'p1', platform: 'metaads', ...more })
    const rows = [
      row('newer', '2026-02-01', { platformUserId: 'login1:adaccount:act_2' }),
      row('oldest', '2026-01-01', { platformUserId: 'login1:adaccount:act_1' }),
      row('other login', '2026-03-01', { platformUserId: 'login2:adaccount:act_3' }),
      row('other profile', '2026-03-01', { platformUserId: 'login1:adaccount:act_1', profileId: 'p2' }),
      row('managed 1', '2026-01-01', { managedByZernio: true, platformUserId: 'x' }),
      row('managed 2', '2026-01-02', { managedByZernio: true, platformUserId: 'y' }),
      row('instagram', '2026-01-01', { platform: 'instagram', platformUserId: '178' }),
    ]
    expect(onePerAdsLogin(rows).map((account) => account.id)).toEqual(['oldest', 'other login', 'other profile', 'managed 1', 'instagram'])
  })

  test('a disconnect waits for its job, and a failed job is an error', async () => {
    const done = zernio({
      [`DELETE /accounts/${ACCOUNT}`]: { id: 'j1', status: 'queued' },
      'GET /jobs/j1': { id: 'j1', status: 'succeeded' },
    })
    expect((await done.run({ method: 'DELETE', path: `/accounts/${ACCOUNT}` })).status).toBe('succeeded')

    const failed = zernio({
      [`DELETE /accounts/${ACCOUNT}`]: { id: 'j1', status: 'queued' },
      'GET /jobs/j1': { id: 'j1', status: 'failed', errors: [{ code: 'account_in_use', message: 'In use' }] },
    })
    expect(await failure(failed.run({ method: 'DELETE', path: `/accounts/${ACCOUNT}` }))).toMatchObject({
      status: 422,
      code: 'account_in_use',
      message: 'In use',
    })
  })

  test('a disconnect counts from the moment Zernio accepts it, however long its job takes', async () => {
    const { calls, run } = zernio({
      [`DELETE /accounts/${ACCOUNT}`]: { id: 'j1', status: 'queued' },
      'GET /jobs/j1': { id: 'j1', status: 'running' },
    })
    expect((await run({ method: 'DELETE', path: `/accounts/${ACCOUNT}`, timeoutMs: 3_600 })).status).toBe('running')
    expect(calls.at(-1)!.timeoutMs).toBeLessThan(3_600)
  })

  test('a profile delete still running when the time is up is not reported as done', async () => {
    const { run } = zernio({
      'DELETE /profiles/p1': { id: 'j1', status: 'queued' },
      'GET /jobs/j1': { id: 'j1', status: 'running' },
    })
    expect((await failure(run({ method: 'DELETE', path: '/profiles/p1', timeoutMs: 3_600 }))).status).toBe(504)
  })

  test('moving an account to the profile it is on changes nothing; to another one is refused', async () => {
    const { calls, run } = zernio({ [`GET /accounts/${ACCOUNT}`]: { id: ACCOUNT, profileId: 'p1' } })
    const move = (profileId: string) => run({ method: 'PATCH', path: `/accounts/${ACCOUNT}`, body: { profileId } })
    expect((await move('p1')).account._id).toBe(ACCOUNT)
    expect((await failure(move('p2'))).code).toBe('account_move_unsupported')
    expect(calls.every((call) => call.method === 'GET')).toBe(true)
  })
})

describe('connect', () => {
  const connect = async (platform: string, query: Record<string, any>, answers = {}) => {
    const { calls, run } = zernio({ 'POST /connections': { authUrl: 'https://zernio.test/a' }, ...answers })
    const result = await run({ method: 'GET', path: `/connect/${platform}`, query: { profileId: 'p1', ...query } })
    expect(result.authUrl).toBe('https://zernio.test/a')
    return calls.at(-1)!.body as Record<string, any>
  }

  test('becomes a connection with Zernio’s own Page picker', async () => {
    expect(await connect('x', { redirect_url: 'https://shogo.test/back', expectedUsername: 'acme' })).toEqual({
      platform: 'twitter',
      profileId: 'p1',
      redirectUrl: 'https://shogo.test/back',
      hostedSelection: true,
      expectedUsername: 'acme',
    })
  })

  test('sends only what a platform takes', async () => {
    expect(await connect('telegram', { redirect_url: 'https://shogo.test/back', expectedUsername: 'acme' })).toEqual({
      platform: 'telegram',
      profileId: 'p1',
    })
    expect(await connect('bluesky', { reconnectAccountId: ACCOUNT })).toEqual({
      platform: 'bluesky',
      profileId: 'p1',
      reconnectAccountId: ACCOUNT,
    })
    expect(await connect('tiktok', { forceReauth: 'true', loginMethod: 'facebook_login' })).not.toHaveProperty('forceReauth')
  })

  test('an Instagram reconnect names the login the account was made with', async () => {
    const account = (loginMethod: string) => ({ [`GET /accounts/${ACCOUNT}`]: { id: ACCOUNT, metadata: { loginMethod } } })
    const query = { reconnectAccountId: ACCOUNT, forceReauth: 'true' }
    expect(await connect('instagram', query, account('instagram_login'))).toMatchObject({
      reconnectAccountId: ACCOUNT,
      loginMethod: 'instagram_login',
      forceReauth: true,
    })
    const viaFacebook = await connect('instagram', query, account('facebook_login'))
    expect(viaFacebook.loginMethod).toBe('facebook_login')
    expect(viaFacebook).not.toHaveProperty('forceReauth')
  })
})

describe('posts', () => {
  const leg = { platform: 'instagram', accountId: ACCOUNT, status: 'pending' }

  test('platform settings move to `platformOptions`, TikTok’s included', async () => {
    const { calls, run } = zernio({ 'POST /posts': { id: POST, status: 'scheduled', platforms: [] } })
    await run({
      method: 'POST',
      path: '/posts',
      body: {
        profileId: 'p1',
        content: 'hi',
        scheduledFor: '2030-01-01T00:00:00Z',
        platforms: [
          { platform: 'instagram', accountId: 'a1', platformSpecificData: { contentType: 'story' } },
          { platform: 'tiktok', accountId: 'a2', platformSpecificData: { tiktokSettings: { privacyLevel: 'SELF_ONLY' } } },
          { platform: 'x', accountId: 'a3' },
        ],
      },
    })
    expect(calls[0]!.body).toEqual({
      content: 'hi',
      scheduledFor: '2030-01-01T00:00:00Z',
      platforms: [
        { platform: 'instagram', accountId: 'a1', platformOptions: { contentType: 'story' } },
        { platform: 'tiktok', accountId: 'a2', platformOptions: { privacyLevel: 'SELF_ONLY' } },
        { platform: 'twitter', accountId: 'a3' },
      ],
    })
  })

  test('options written with their v1 names get the v2 ones', async () => {
    const { calls, run } = zernio({ 'POST /posts': { id: POST, status: 'scheduled', platforms: [] } })
    const target = (platform: string, platformSpecificData: unknown) => ({ platform, accountId: 'a', platformSpecificData })
    await run({
      method: 'POST',
      path: '/posts',
      body: {
        content: 'hi',
        scheduledFor: '2030-01-01T00:00:00Z',
        platforms: [
          target('threads', { topic_tag: 'dev' }),
          target('x', { poll: { options: ['a', 'b'], duration_minutes: 60 } }),
          target('facebook', { firstComment: 'one', facebookSettings: { draft: true } }),
          target('instagram', { reelCover: 'https://m.test/1.jpg' }),
          target('tiktok', { tiktokSettings: { videoCoverImageUrl: 'https://m.test/1.jpg', privacy_level: 'SELF_ONLY' } }),
          target('x', { article: { title: 't', content_state: { blocks: [{ entity_ranges: [] }] } } }),
          target('x', { inReplyToTweetId: '1' }),
          target('discord', { embeds: [{ footer: { text: 'f', icon_url: 'https://m.test/1.png' } }] }),
        ],
      },
    })
    expect((calls[0]!.body as any).platforms.map((leg: any) => leg.platformOptions)).toEqual([
      { topicTag: 'dev' },
      { poll: { options: ['a', 'b'], durationMinutes: 60 } },
      { firstComment: 'one', draft: true },
      { thumbnailUrl: 'https://m.test/1.jpg' },
      { thumbnailUrl: 'https://m.test/1.jpg', privacyLevel: 'SELF_ONLY' },
      { article: { title: 't', content_state: { blocks: [{ entity_ranges: [] }] } } },
      { replyToTweetId: '1' },
      { embeds: [{ footer: { text: 'f', iconUrl: 'https://m.test/1.png' } }] },
    ])
  })

  test('a post with no time to go out is a draft, and only a draft with no destination names its profile', async () => {
    const { calls, run } = zernio({ 'POST /posts': { id: POST, status: 'draft', platforms: [] } })
    await run({ method: 'POST', path: '/posts', body: { profileId: 'p1', content: 'hi' } })
    expect(calls[0]!.body).toEqual({ profileId: 'p1', content: 'hi', isDraft: true })
  })

  test('publish now waits until the platform answers', async () => {
    const at = '2026-01-01T00:00:00Z'
    const { calls, run } = zernio({
      'POST /posts': { id: POST, status: 'scheduled', scheduledFor: '2099-01-01T00:00:00Z', platforms: [leg] },
      [`GET /posts/${POST}`]: [
        new SocialError(502, 'zernio_unreachable', 'Could not reach Zernio.'),
        { id: POST, status: 'publishing', scheduledFor: at, platforms: [{ ...leg, status: 'processing' }] },
        { id: POST, status: 'published', scheduledFor: at, platforms: [{ ...leg, status: 'published', publishedAt: at, platformPostUrl: 'https://ig.test/1' }] },
      ],
    })
    const { post } = await run({ method: 'POST', path: '/posts', body: { content: 'hi', publishNow: true, platforms: [leg] }, timeoutMs: 60_000 })
    expect(post).toMatchObject({ _id: POST, status: 'published', publishedAt: at, platforms: [{ status: 'published', platformPostUrl: 'https://ig.test/1' }] })
    expect(calls.map((call) => call.method)).toEqual(['POST', 'GET', 'GET', 'GET'])
  })

  test('publish now that outlasts the caller answers `publishing`, not an error', async () => {
    const { run } = zernio({
      'POST /posts': { id: POST, status: 'publishing', platforms: [leg] },
      [`GET /posts/${POST}`]: { id: POST, status: 'publishing', platforms: [{ ...leg, status: 'uploading' }] },
    })
    const { post } = await run({ method: 'POST', path: '/posts', body: { content: 'hi', publishNow: true, platforms: [leg] }, timeoutMs: 3_600 })
    expect(post.platforms[0].status).toBe('publishing')
  })

  test('a leg is `publishing` once due, still `pending` before that or while it is held', async () => {
    const read = async (post: Record<string, unknown>, more = {}) => {
      const { run } = zernio({ [`GET /posts/${POST}`]: { id: POST, status: 'scheduled', ...post, platforms: [{ ...leg, ...more }] } })
      return (await run({ method: 'GET', path: `/posts/${POST}` })).post.platforms[0].status
    }
    expect(await read({ scheduledFor: '2026-01-01T00:00:00Z' })).toBe('publishing')
    expect(await read({ scheduledFor: '2099-01-01T00:00:00Z' })).toBe('pending')
    expect(await read({ scheduledFor: '2026-01-01T00:00:00Z' }, { deferral: { reason: 'daily_limit' } })).toBe('pending')
    expect(await read({ status: 'draft', scheduledFor: null })).toBe('pending')
    expect(await read({ status: 'publishing' }, { status: 'uploading' })).toBe('publishing')
  })

  test('a failed leg gives its message as text', async () => {
    const error = { message: 'Media could not be downloaded', category: 'user_content' }
    const { run } = zernio({ [`GET /posts/${POST}`]: { id: POST, status: 'failed', platforms: [{ ...leg, status: 'failed', error }] } })
    expect((await run({ method: 'GET', path: `/posts/${POST}` })).post.platforms[0]).toMatchObject({
      error: 'Media could not be downloaded',
      errorCategory: 'user_content',
    })
  })

  test('a note on a leg that is still going out is not a failure', async () => {
    const error = { message: 'This video is large, so we are sending it in parts.', category: null }
    const read = async (status: string) => {
      const { run } = zernio({ [`GET /posts/${POST}`]: { id: POST, status: 'publishing', platforms: [{ ...leg, status, error }] } })
      return (await run({ method: 'GET', path: `/posts/${POST}` })).post.platforms[0]
    }
    for (const status of ['pending', 'processing', 'uploading']) {
      expect(await read(status)).toMatchObject({ status: 'publishing', error: null, errorCategory: null, platformError: null })
    }
    expect(await read('failed')).toMatchObject({ status: 'failed', error: error.message })
  })

  test('an edit never sends the profile the relay adds', async () => {
    const { calls, run } = zernio({ [`PATCH /posts/${POST}`]: { id: POST, status: 'draft', platforms: [] } })
    await run({ method: 'PATCH', path: `/posts/${POST}`, body: { content: 'new', profileId: 'p1' } })
    expect(calls[0]!.body).toEqual({ content: 'new' })
  })

  test('an edit can clear the text and the time', async () => {
    const { calls, run } = zernio({ [`PATCH /posts/${POST}`]: { id: POST, status: 'draft', platforms: [] } })
    await run({ method: 'PATCH', path: `/posts/${POST}`, body: { content: '', scheduledFor: null } })
    expect(calls[0]!.body).toEqual({ content: '', scheduledFor: null })
  })

  test('a page number is turned into cursors', async () => {
    const posts = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ id: `post${from + i}`, platforms: [] }))
    const { calls, run } = zernio({ 'GET /posts': [page(posts(1, 3), 'c1'), page(posts(4, 1))] })
    const result = await run({ method: 'GET', path: '/posts', query: { limit: 2, page: 2 } })
    expect(result.posts.map((post: any) => post._id)).toEqual(['post3', 'post4'])
    expect(calls.map((call) => call.query!.cursor)).toEqual([undefined, 'c1'])
  })

  test('unpublish succeeds only when the platform removed the post', async () => {
    const run = (job: Record<string, unknown>) =>
      zernio({ [`POST /posts/${POST}/platform-deletions`]: { id: 'j1', status: 'queued' }, 'GET /jobs/j1': { id: 'j1', ...job } }).run({
        method: 'POST',
        path: `/posts/${POST}/unpublish`,
        body: { platform: 'facebook' },
        timeoutMs: 3_600,
      })
    expect(await run({ status: 'succeeded' })).toEqual({ success: true })
    expect((await failure(run({ status: 'failed', errors: [{ code: 'platform_error', message: 'Gone' }] }))).message).toBe('Gone')
    expect((await failure(run({ status: 'running' }))).status).toBe(504)
  })

  test('unpublishing again after a slow removal finished succeeds', async () => {
    const answer = (status: string) =>
      new SocialError(400, 'invalid_field_value', `Can only unpublish posts with "published" status. Current status: ${status}`)
    const run = (status: string) =>
      zernio({ [`POST /posts/${POST}/platform-deletions`]: answer(status) }).run({
        method: 'POST',
        path: `/posts/${POST}/unpublish`,
        body: { platform: 'facebook' },
      })
    expect(await run('cancelled')).toEqual({ success: true })
    expect((await failure(run('pending'))).status).toBe(400)
  })
})

describe('inbox', () => {
  test('a conversation keeps the id its stored row has', async () => {
    const { run } = zernio({
      'GET /conversations': page([
        { id: 'z1', platform: 'instagram', platformConversationId: 't_1' },
        { id: 'z2', platform: 'whatsapp', platformConversationId: '34600' },
      ]),
    })
    const { data } = await run({ method: 'GET', path: '/inbox/conversations' })
    expect(data.map((row: any) => row.id)).toEqual(['t_1', 'z2'])
  })

  test('a DM goes to /messages with its conversation in the body', async () => {
    const { calls, run } = zernio({ 'POST /messages': { messageId: 'm1' } })
    const sent = await run({ method: 'POST', path: '/inbox/conversations/t_1/messages', body: { accountId: ACCOUNT, message: 'hi' } })
    expect(calls[0]!.body).toEqual({ accountId: ACCOUNT, conversationId: 't_1', message: 'hi' })
    expect(sent.data.messageId).toBe('m1')
  })

  test('comments are listed by the platform’s id, replies included', async () => {
    const { run } = zernio({
      'GET /comments': page([
        { id: 'a:p:c1', platformCommentId: 'c1', replies: [{ id: 'a:p:c2', platformCommentId: 'c2', parentId: 'a:p:c%3A1' }] },
      ]),
    })
    const { comments } = await run({ method: 'GET', path: '/inbox/comments/p', query: { accountId: 'a' } })
    expect(comments[0]).toMatchObject({ id: 'c1', replies: [{ id: 'c2', parentId: 'c:1' }] })
  })

  test('a reply names the comment by account, platform post and comment', async () => {
    const { calls, run } = zernio({
      [`GET /posts/${POST}`]: { id: POST, platforms: [{ accountId: ACCOUNT, platformPostId: 'urn:li:share:1' }] },
      [`POST /comments/${encodeURIComponent(`${ACCOUNT}:urn%3Ali%3Ashare%3A1:c%3A1`)}/replies`]: { id: 'x', platformCommentId: 'c2' },
    })
    const reply = await run({ method: 'POST', path: `/inbox/comments/${POST}`, body: { accountId: ACCOUNT, message: 'thanks', commentId: 'c:1' } })
    expect(reply.data.commentId).toBe('c2')
    expect(calls.at(-1)!.body).toEqual({ text: 'thanks' })
  })
})

describe('automations', () => {
  const body = {
    name: 'Merge',
    profileId: 'p1',
    accountId: ACCOUNT,
    keywords: ['MERGE'],
    dmMessage: 'Here it is',
    commentReply: 'Sent!',
    dmDelaySeconds: 30,
  }

  test('a keyword waits, sends the DM and then answers in public', () => {
    const automation = commentAutomationToV2(body, 'instagram')
    expect(automation.trigger.entry).toEqual(['delay'])
    expect(automation.graph.nodes.map((node: any) => node.type)).toEqual(['delay', 'messages.send', 'comments.reply'])
    expect(automation.graph.edges).toEqual([
      { source: 'delay', target: 'dm' },
      { source: 'dm', target: 'reply', sourceHandle: 'sent' },
    ])
  })

  test('a platform with no private replies only answers the comment', () => {
    const automation = commentAutomationToV2({ ...body, dmDelaySeconds: 0 }, 'threads')
    expect(automation.trigger.entry).toEqual(['reply'])
    expect(automation.graph.nodes.map((node: any) => node.type)).toEqual(['comments.reply'])
  })

  test('a sequence keeps its graph, and its trigger names the account', async () => {
    const nodes = [
      { id: 't', type: 'trigger', config: { triggerType: 'message.received' } },
      { id: 'm', type: 'send_message', config: { text: 'hi' } },
    ]
    const edges = [{ source: 't', target: 'm' }]
    const { calls, run } = zernio({
      'POST /automations': { id: 'w1', status: 'draft' },
      'POST /automations/w1/activate': { id: 'w1', status: 'active' },
      'POST /automations/w1/pause': { id: 'w1', status: 'paused' },
    })
    const created = await run({ method: 'POST', path: '/workflows', body: { name: 'S', profileId: 'p1', accountId: ACCOUNT, platform: 'instagram', nodes, edges } })
    expect(calls[0]!.body).toEqual({
      name: 'S',
      trigger: { type: 'message.received', accountId: ACCOUNT },
      graph: { nodes, edges, entryNodeId: 't' },
    })
    expect(created.workflow).toMatchObject({ _id: 'w1', isActive: false })
    expect((await run({ method: 'POST', path: '/workflows/w1/activate' })).workflow.isActive).toBe(true)
    expect((await run({ method: 'POST', path: '/workflows/w1/pause' })).workflow.isActive).toBe(false)
  })

  test('pausing one changes its status', async () => {
    const { calls, run } = zernio({ 'PATCH /automations/au1': { id: 'au1', status: 'paused' } })
    const result = await run({ method: 'PATCH', path: '/comment-automations/au1', body: { isActive: false } })
    expect(calls[0]!.body).toEqual({ status: 'paused' })
    expect(result.automation).toMatchObject({ _id: 'au1', isActive: false })
  })
})

test('an operation nobody names is refused before any call', async () => {
  const { calls, run } = zernio({})
  expect((await failure(run({ method: 'GET', path: '/users' }))).code).toBe('zernio_operation_unknown')
  expect(calls).toHaveLength(0)
})
