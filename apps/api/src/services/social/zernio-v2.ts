// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Zernio API v2, behind the operations the social services already speak.
 *
 * The services, the relay allowlist and every installed desktop name a Zernio
 * call the way API v1 did (`/connect/:platform`, `/inbox/conversations`,
 * `_id`, `{ accounts: [...] }`). A desktop only updates when its owner does, so
 * those names are a wire format we cannot change in one go. This module is the
 * one place that knows v2: it turns such an operation into v2 calls and gives
 * the answer back in the shape the callers read.
 *
 * It holds no key and no retry logic: `client.ts` hands it a `send` that has both.
 */

import { randomUUID } from 'node:crypto'
import { SocialError, type ZernioRequest } from './client'

/** One authenticated v2 call. Rejects with a `SocialError` on a non-2xx. */
export type SendV2 = <T = any>(req: ZernioRequest) => Promise<T>

type Json = Record<string, any>

interface Call {
  req: ZernioRequest
  /** The decoded values of the `:param` segments, in order. */
  ids: string[]
  query: Json
  body: Json
  send: SendV2
  /** When the caller gives up, as an epoch in milliseconds. */
  until: number
  /** When to stop polling and answer, which is a little before that. */
  deadline: number
}

const PAGE_LIMIT = 100
const DEFAULT_BUDGET_MS = 15_000
/** Kept back from the caller's budget so our answer beats their timeout. */
const ANSWER_MARGIN_MS = 3_000
/** v1 published inside the request; v2 publishes in a job, so we wait this long for it. */
const PUBLISH_WAIT_MS = 75_000
const POLL_MS = [500, 1_000, 2_000, 3_000, 5_000]
const ZERNIO_ID = /^[a-f0-9]{24}$/

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const enc = encodeURIComponent
const isRecord = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)

function compact(record: Json): Json {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined && value !== null && value !== ''))
}

function limitOf(value: unknown): number | undefined {
  const limit = Number(value)
  return Number.isFinite(limit) && limit > 0 ? Math.min(Math.floor(limit), PAGE_LIMIT) : undefined
}

/** `x` is what our own rows and tools call it; Zernio only answers to `twitter`. */
function platformName(platform: unknown): unknown {
  return platform === 'x' ? 'twitter' : platform
}

function withId(resource: any): Json {
  return isRecord(resource) ? { ...resource, _id: resource.id } : {}
}

/** v1 wrapped a resource in its name; readers take either the wrapper or the root. */
function envelope(name: string, resource: Json): Json {
  return { ...resource, [name]: resource }
}

/** One operation can take several calls, and they share the time the caller gave it. */
const timeLeft = (call: Call) => Math.max(call.until - Date.now(), 1_000)

function get(call: Call, path: string, query?: Json): Promise<any> {
  return call.send({ method: 'GET', path, query, timeoutMs: timeLeft(call) })
}

/** Creates and deletes must carry an `Idempotency-Key` on v2, whether or not the caller has one. */
function write(call: Call, method: 'POST' | 'DELETE', path: string, body?: Json): Promise<any> {
  return call.send({
    method,
    path,
    body,
    idempotencyKey: call.req.idempotencyKey ?? randomUUID(),
    timeoutMs: timeLeft(call),
  })
}

function patch(call: Call, path: string, body: Json): Promise<any> {
  return call.send({ method: 'PATCH', path, body, timeoutMs: timeLeft(call) })
}

/** Follow the cursors until `count` rows are in hand: a filtered v2 page can be short. */
async function collect(call: Call, path: string, query: Json, count = Infinity): Promise<Json[]> {
  const rows: Json[] = []
  let cursor: string | undefined
  do {
    const page = await get(call, path, { ...query, limit: Math.min(count - rows.length, PAGE_LIMIT), cursor })
    rows.push(...(page?.data ?? []))
    cursor = page?.pagination?.hasMore ? page.pagination.nextCursor : undefined
  } while (cursor && rows.length < count)
  return rows
}

async function poll<T>(call: { deadline: number }, read: () => Promise<T>, done: (value: T) => boolean, first: T): Promise<T> {
  let value = first
  for (let attempt = 0; !done(value); attempt++) {
    const pause = POLL_MS[Math.min(attempt, POLL_MS.length - 1)]!
    if (Date.now() + pause > call.deadline) return value
    await wait(pause)
    value = await read()
  }
  return value
}

/** What v1 did inside the request, v2 answers with a 202 and a job. */
async function settleJob(call: Call, job: Json): Promise<Json> {
  const settled = (value: Json) => value?.status === 'succeeded' || value?.status === 'failed'
  const last = await poll(call, () => get(call, `/jobs/${enc(job.id)}`), settled, job)
  if (last?.status === 'failed') {
    const error = last.errors?.[0] ?? {}
    throw new SocialError(422, error.code ?? 'zernio_job_failed', error.message ?? 'Zernio could not finish the operation.')
  }
  return last
}

/** For a job whose result the caller needs: still running when the time is up is an error. */
async function finishJob(call: Call, job: Json): Promise<Json> {
  const last = await settleJob(call, job)
  if (last?.status !== 'succeeded') throw new SocialError(504, 'zernio_timeout', 'Zernio is still working on it.')
  return last
}

// ---------------------------------------------------------------- accounts

function accountToV1(account: Json): Json {
  const broken = account.needsReconnection === true || account.status === 'disconnected'
  return { ...withId(account), needsReconnect: broken, tokenHealthy: !broken }
}

/**
 * v1 listed an ads login once, however many ad accounts it reaches; v2 lists
 * each one. Every listed account is a monthly charge here, so keep v1's row:
 * the oldest of each login, and of the ad accounts Zernio manages.
 */
export function onePerAdsLogin(accounts: Json[]): Json[] {
  const loginOf = (account: Json): string | null => {
    if (account.managedByZernio) return 'zernio-managed'
    const [login, adAccount] = String(account.platformUserId ?? '').split(':adaccount:')
    return adAccount === undefined ? null : login!
  }
  const age = (account: Json) => `${account.createdAt}:${account.id}`
  const oldest = new Map<string, Json>()
  const keyOf = (account: Json, login: string) => [account.profileId, account.platform, login].join('|')
  for (const account of accounts) {
    const login = loginOf(account)
    if (login === null) continue
    const kept = oldest.get(keyOf(account, login))
    if (!kept || age(account) < age(kept)) oldest.set(keyOf(account, login), account)
  }
  return accounts.filter((account) => {
    const login = loginOf(account)
    return login === null || oldest.get(keyOf(account, login)) === account
  })
}

/** Zernio takes the account out before it answers; the job only clears up after it, so a slow one is no failure. */
async function disconnectAccount(call: Call): Promise<Json> {
  return settleJob(call, await write(call, 'DELETE', `/accounts/${enc(call.ids[0]!)}`))
}

async function listAccounts(call: Call): Promise<Json> {
  const accounts = await collect(call, '/accounts', { profileId: call.query.profileId })
  return { accounts: onePerAdsLogin(accounts).map(accountToV1) }
}

/** v2 has no move between profiles. The relay only ever names the caller's own profile, so it is a no-op or an error. */
async function moveAccount(call: Call): Promise<Json> {
  const account = await get(call, `/accounts/${enc(call.ids[0]!)}`)
  if (account?.profileId !== call.body.profileId) {
    throw new SocialError(400, 'account_move_unsupported', 'Reconnect the account on the other profile to move it.')
  }
  return envelope('account', accountToV1(account))
}

/** Platforms whose connect has no Page, board or location to pick, and says so when asked for a picker. */
const NO_PICKER = new Set(['bluesky', 'telegram'])
/** Platforms that take the handle the connect is for. */
const NO_EXPECTED_USERNAME = new Set([...NO_PICKER, 'discord', 'slack', 'whatsapp'])

/** v2 wants a reconnect to name the login the account was made with; v1 worked it out. */
async function instagramLogin(call: Call): Promise<string | undefined> {
  const { loginMethod, reconnectAccountId } = call.query
  if (loginMethod || !reconnectAccountId) return loginMethod
  const account = await get(call, `/accounts/${enc(reconnectAccountId)}`, { include: 'metadata' })
  return account?.metadata?.loginMethod
}

async function connect(call: Call): Promise<Json> {
  const platform = String(platformName(call.ids[0]))
  const { query } = call
  const loginMethod = platform === 'instagram' ? await instagramLogin(call) : undefined
  return write(
    call,
    'POST',
    '/connections',
    compact({
      platform,
      profileId: query.profileId,
      redirectUrl: platform === 'telegram' ? undefined : query.redirect_url,
      reconnectAccountId: platform === 'telegram' ? undefined : query.reconnectAccountId,
      hostedSelection: NO_PICKER.has(platform) ? undefined : true,
      expectedUsername: NO_EXPECTED_USERNAME.has(platform) ? undefined : query.expectedUsername,
      loginMethod,
      // Instagram Login only: v1 ignored it anywhere else, v2 refuses it.
      forceReauth:
        platform === 'instagram' && loginMethod !== 'facebook_login' && String(query.forceReauth) === 'true' ? true : undefined,
    }),
  )
}

// ------------------------------------------------------------------- posts

/** Options v2 calls something else, besides the ones it only writes in camelCase. */
const RENAMED_OPTIONS: Record<string, Record<string, string>> = {
  twitter: { inReplyToTweetId: 'replyToTweetId' },
  facebook: { targetPageId: 'pageId' },
  instagram: { instagramThumbnail: 'thumbnailUrl', reelCover: 'thumbnailUrl' },
  linkedin: { targetOrganizationUrn: 'organizationUrn' },
  pinterest: { board: 'boardId', coverImageUrl: 'thumbnailUrl', url: 'link' },
  youtube: { thumbnail: 'thumbnailUrl' },
  googlebusiness: { targetLocationId: 'locationId' },
  tiktok: {
    videoCoverImageUrl: 'thumbnailUrl',
    allowComments: 'allowComment',
    contentPreview: 'contentPreviewConfirmed',
    expressConsent: 'expressConsentGiven',
  },
  reddit: {
    subredditName: 'subreddit',
    sr: 'subreddit',
    redditFlairId: 'flairId',
    sendreplies: 'sendReplies',
    videogif: 'videoGif',
    videoPosterUrl: 'thumbnailUrl',
  },
}

/** `topic_tag`, `poll.duration_minutes`, `embeds[].footer.icon_url`: v1 kept the platform's spelling, v2 has one. */
function camelKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelKeys)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, inner]) => [key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase()), camelKeys(inner)]),
  )
}

/**
 * v1 `platformSpecificData` is v2 `platformOptions`. The options are the ones
 * people already write for v1, and v2 refuses the whole post for a name it does
 * not know, so the old names are translated here.
 */
function platformOptions(platform: unknown, data: unknown, tiktok: unknown): Json | undefined {
  // `mediaType` was TikTok's; v2 reads it from the media.
  const { tiktokSettings, facebookSettings, mediaType: _mediaType, ...rest } = isRecord(data) ? data : ({} as Json)
  const named = camelKeys({ ...(isRecord(tiktok) ? tiktok : {}), ...rest, ...tiktokSettings, ...facebookSettings }) as Json
  // An X Article is X's own document, which v2 passes on as X spells it.
  if (rest.article) named.article = rest.article
  const renamed = RENAMED_OPTIONS[platformName(platform) as string] ?? {}
  const options = Object.fromEntries(Object.entries(named).map(([key, value]) => [renamed[key] ?? key, value]))
  return Object.keys(options).length ? options : undefined
}

function legsToV2(platforms: unknown, tiktokSettings: unknown): unknown {
  if (!Array.isArray(platforms)) return undefined
  return platforms.map(({ platformSpecificData, platform, ...leg }: Json) => {
    const options = platformOptions(platform, platformSpecificData, platform === 'tiktok' ? tiktokSettings : undefined)
    return { ...leg, platform: platformName(platform), ...(options ? { platformOptions: options } : {}) }
  })
}

function postToV2({ profileId, draft, isDraft, tiktokSettings, platforms, scheduledFor, ...rest }: Json): Json {
  const legs = legsToV2(platforms, tiktokSettings)
  return {
    ...rest,
    platforms: legs,
    scheduledFor,
    isDraft: isDraft ?? draft,
    // Each destination names its profile; only a draft with none has to say it.
    profileId: Array.isArray(legs) && legs.length ? undefined : profileId,
  }
}

/**
 * v2 calls a leg `pending` until its turn comes, then `processing`, and
 * `uploading` while the platform works on the media. Once the post is due they
 * are all what the rows here call `publishing`: a leg we have to check again.
 */
function legToV1(leg: Json, post: Json, sentNow: boolean): Json {
  const due =
    sentNow ||
    post.status === 'publishing' ||
    (post.status === 'scheduled' && Date.parse(leg.scheduledFor ?? post.scheduledFor) <= Date.now())
  const waiting = leg.status === 'pending' && (!due || leg.hold || leg.deferral)
  const inFlight = ['pending', 'processing', 'uploading'].includes(leg.status) && !waiting
  // v2 also explains a leg that is still going out ("this video is sent in parts").
  // The callers read any error text as a failure, and would let the post go out again.
  const failed = leg.status === 'failed'
  return {
    ...leg,
    status: inFlight ? 'publishing' : leg.status,
    error: (failed && leg.error?.message) || null,
    errorCategory: (failed && leg.error?.category) || null,
    platformError: failed ? leg.platformError : null,
  }
}

/** `sentNow` is for a post created with `publishNow`, which is due whatever its times say. */
export function postToV1(post: Json, sentNow = false): Json {
  const legs: Json[] = post.platforms ?? []
  return {
    ...withId(post),
    publishedAt: legs.map((leg) => leg.publishedAt).filter(Boolean).sort()[0] ?? null,
    platforms: legs.map((leg) => legToV1(leg, post, sentNow)),
  }
}

async function createPost(call: Call): Promise<Json> {
  const body = compact(postToV2(call.body))
  if (!body.publishNow && !body.scheduledFor && !body.queuedFromProfile) body.isDraft = true
  const created = await write(call, 'POST', '/posts', body)
  if (!body.publishNow) return envelope('post', postToV1(created))

  // The post exists from here on, so a failed read must not look like a failed publish.
  const read = (last: Json) => () => get(call, `/posts/${enc(created.id)}`).catch(() => last)
  const inFlight = (post: Json) => postToV1(post, true).platforms.some((leg: Json) => leg.status === 'publishing')
  const deadline = Math.min(call.deadline, Date.now() + PUBLISH_WAIT_MS)
  const post = await poll({ deadline }, read(created), (value) => !inFlight(value), created)
  return envelope('post', postToV1(post, true))
}

/** The relay adds the caller's profile to every body, and a post cannot change profile. */
function updatePost(call: Call): Promise<Json> {
  const { profileId: _profileId, ...changes } = call.body
  return patch(call, `/posts/${enc(call.ids[0]!)}`, postToV2(changes))
}

const POST_SORTS: Record<string, string> = { status: 'status-asc', platform: 'platform-asc' }

async function listPosts(call: Call): Promise<Json> {
  const { limit: rawLimit, page, offset, sortBy, platform, ...filters } = call.query
  const limit = limitOf(rawLimit) ?? 10
  const skip = Number(offset) || (Math.max(Number(page) || 1, 1) - 1) * limit
  const rows = await collect(
    call,
    '/posts',
    compact({ ...filters, platform: platformName(platform), sort: sortBy ? (POST_SORTS[sortBy] ?? sortBy) : undefined }),
    skip + limit,
  )
  return { posts: rows.slice(skip, skip + limit).map((post) => postToV1(post)) }
}

/** What v2 answers when an earlier removal finished after its caller had stopped waiting. */
const isAlreadyRemoved = (err: unknown) => err instanceof SocialError && /Current status: cancelled/.test(err.message)

async function unpublishPost(call: Call): Promise<Json> {
  try {
    const job = await write(
      call,
      'POST',
      `/posts/${enc(call.ids[0]!)}/platform-deletions`,
      compact({ platform: platformName(call.body.platform), accountId: call.body.accountId }),
    )
    await finishJob(call, job)
  } catch (err) {
    if (!isAlreadyRemoved(err)) throw err
  }
  return { success: true }
}

// ------------------------------------------------------------------- inbox

/** Platforms whose conversations v1 listed by Zernio's own id; the others go by the platform's. */
const ZERNIO_CONVERSATION_IDS = new Set([
  'telegram',
  'whatsapp',
  'sms',
  'rcs',
  'slack',
  'tiktok',
  'imessage',
  'line',
  'wechat',
  'googlechat',
  'teams',
])

async function listConversations(call: Call): Promise<Json> {
  const { limit, platform, ...filters } = call.query
  const page = await get(call, '/conversations', {
    ...filters,
    platform: platformName(platform),
    limit: limitOf(limit),
    include: 'unreadCount',
  })
  // Keep the id v1 listed: it is the one the stored conversations hold.
  const data = (page?.data ?? []).map((row: Json) =>
    ZERNIO_CONVERSATION_IDS.has(row.platform) ? row : { ...row, id: row.platformConversationId ?? row.id },
  )
  return { ...page, data }
}

async function listMessages(call: Call): Promise<Json> {
  const { limit, sortOrder, accountId } = call.query
  const page = await get(call, `/conversations/${enc(call.ids[0]!)}/messages`, {
    accountId,
    limit: limitOf(limit),
    sort: sortOrder ? `sent-${sortOrder}` : undefined,
  })
  return { ...page, messages: page?.data ?? [] }
}

async function sendMessage(call: Call): Promise<Json> {
  const { accountId, message } = call.body
  const sent = await write(call, 'POST', '/messages', { accountId, conversationId: call.ids[0], message })
  return { success: true, data: { ...sent, messageId: sent?.messageId ?? sent?.id } }
}

async function listCommentedPosts(call: Call): Promise<Json> {
  const { limit, platform, ...filters } = call.query
  return get(call, '/comments/posts', { ...filters, platform: platformName(platform), limit: limitOf(limit) })
}

/** v2 names a comment `{accountId}:{platformPostId}:{platformCommentId}`; the rows here hold the platform's id. */
export function commentToV1(comment: Json): Json {
  return {
    ...comment,
    id: comment.platformCommentId ?? comment.id,
    ...(typeof comment.parentId === 'string' ? { parentId: decodeURIComponent(comment.parentId.split(':').pop()!) } : {}),
    ...(Array.isArray(comment.replies) ? { replies: comment.replies.map(commentToV1) } : {}),
  }
}

async function listComments(call: Call): Promise<Json> {
  const { accountId, limit, commentId } = call.query
  const page = await get(call, '/comments', {
    accountId,
    postId: call.ids[0],
    limit: limitOf(limit),
    parentCommentId: commentId,
  })
  return { ...page, comments: (page?.data ?? []).map(commentToV1) }
}

/** A comment is named by its post on the platform, and a webhook gives us Zernio's id for posts made with Zernio. */
async function platformPostIdOf(call: Call, postId: string, accountId: string): Promise<string> {
  if (!ZERNIO_ID.test(postId)) return postId
  const post = await get(call, `/posts/${postId}`)
  const leg = (post?.platforms ?? []).find((candidate: Json) => candidate.accountId === accountId)
  if (!leg?.platformPostId) throw new SocialError(404, 'post_not_found', 'That post is not on this account.')
  return leg.platformPostId
}

async function replyToComment(call: Call): Promise<Json> {
  const postId = call.ids[0]!
  const { accountId, message, commentId } = call.body
  if (!commentId) {
    const comment = await write(call, 'POST', '/comments', { accountId, postId, text: message })
    return { success: true, data: { ...comment, commentId: comment?.platformCommentId ?? comment?.id } }
  }
  const id = [accountId, await platformPostIdOf(call, postId, accountId), commentId].map(enc).join(':')
  const reply = await write(call, 'POST', `/comments/${enc(id)}/replies`, { text: message })
  return { success: true, data: { ...reply, commentId: reply?.platformCommentId ?? reply?.id } }
}

// ------------------------------------------------------------- automations

const PRIVATE_REPLY_PLATFORMS = new Set(['instagram', 'facebook'])

/** The v2 graph for "someone comments a keyword": wait, send the DM, then answer in public. */
export function commentAutomationToV2(body: Json, platform: string): Json {
  const seconds = Number(body.dmDelaySeconds) || 0
  const sendsDm = PRIVATE_REPLY_PLATFORMS.has(platform)
  const first = sendsDm ? 'dm' : 'reply'
  const nodes: Json[] = []
  const edges: Json[] = []
  if (seconds > 0) {
    nodes.push({ id: 'delay', type: 'delay', config: { delaySeconds: seconds } })
    edges.push({ source: 'delay', target: first })
  }
  if (sendsDm) nodes.push({ id: 'dm', type: 'messages.send', config: { via: 'trigger', text: body.dmMessage } })
  if (body.commentReply) {
    nodes.push({
      id: 'reply',
      type: 'comments.reply',
      config: { text: body.commentReply, publicReplyPolicy: 'after_dm', secondsAfterTrigger: seconds },
    })
    if (sendsDm) edges.push({ source: 'dm', target: 'reply', sourceHandle: 'sent' })
  }
  return {
    name: body.name,
    status: body.isActive === false ? 'paused' : 'active',
    trigger: compact({
      type: 'comment.keyword',
      profileId: body.profileId,
      accountId: body.accountId,
      platformPostId: body.platformPostId,
      filter: {
        left: { var: 'comment.text' },
        op: 'matches_text',
        right: { keywords: body.keywords ?? [], mode: body.matchMode ?? 'contains' },
      },
      entry: [seconds > 0 ? 'delay' : first],
    }),
    limits: { repeat: { mode: 'once' } },
    graph: { nodes, edges },
  }
}

export function workflowToV2({ profileId, accountId, platform, nodes = [], edges = [], ...rest }: Json): Json {
  const entry = nodes.find((node: Json) => node.type === 'trigger')
  return {
    ...rest,
    trigger: { type: entry?.config?.triggerType, accountId },
    graph: { nodes, edges, ...(entry ? { entryNodeId: entry.id } : {}) },
  }
}

function automationToV1(name: 'automation' | 'workflow', automation: Json): Json {
  return { success: true, [name]: { ...withId(automation), isActive: automation?.status === 'active' } }
}

async function createCommentAutomation(call: Call): Promise<Json> {
  const account = await get(call, `/accounts/${enc(call.body.accountId)}`)
  const created = await write(call, 'POST', '/automations', commentAutomationToV2(call.body, account.platform))
  return automationToV1('automation', created)
}

async function createWorkflow(call: Call): Promise<Json> {
  return automationToV1('workflow', await write(call, 'POST', '/automations', workflowToV2(call.body)))
}

async function updateCommentAutomation(call: Call): Promise<Json> {
  const { isActive, name, ...others } = call.body
  if (Object.keys(others).length) {
    throw new SocialError(400, 'invalid_body', 'Only name and isActive can change. Create the automation again to change what it does.')
  }
  const status = typeof isActive === 'boolean' ? (isActive ? 'active' : 'paused') : undefined
  return automationToV1('automation', await patch(call, `/automations/${enc(call.ids[0]!)}`, compact({ name, status })))
}

async function updateWorkflow(call: Call): Promise<Json> {
  const { nodes, edges, name, status, description } = call.body
  const graph = nodes ? workflowToV2({ nodes, edges }).graph : undefined
  const changes = compact({ name, status, description, graph })
  return automationToV1('workflow', await patch(call, `/automations/${enc(call.ids[0]!)}`, changes))
}

function listAutomations(kind: string, key: string) {
  return async (call: Call): Promise<Json> => ({
    [key]: (await collect(call, '/automations', { kind, profileId: call.query.profileId })).map(withId),
  })
}

function getAutomation(name: 'automation' | 'workflow') {
  return async (call: Call): Promise<Json> => automationToV1(name, await get(call, `/automations/${enc(call.ids[0]!)}`))
}

function setAutomation(action: 'activate' | 'pause') {
  return async (call: Call): Promise<Json> =>
    automationToV1('workflow', await write(call, 'POST', `/automations/${enc(call.ids[0]!)}/${action}`))
}

const deleteAutomation = (call: Call) => write(call, 'DELETE', `/automations/${enc(call.ids[0]!)}`)

// ------------------------------------------------------------------ routes

const profileToV1 = (profile: Json) => envelope('profile', withId(profile))

const ROUTES: Array<[method: string, path: string, handle: (call: Call) => Promise<any>]> = [
  ['GET', '/profiles', async (call) => ({ profiles: (await collect(call, '/profiles', call.query)).map(withId) })],
  ['POST', '/profiles', async (call) => profileToV1(await write(call, 'POST', '/profiles', call.body))],
  ['GET', '/profiles/:id', async (call) => profileToV1(await get(call, `/profiles/${enc(call.ids[0]!)}`))],
  ['PATCH', '/profiles/:id', async (call) => profileToV1(await patch(call, `/profiles/${enc(call.ids[0]!)}`, call.body))],
  ['DELETE', '/profiles/:id', async (call) => finishJob(call, await write(call, 'DELETE', `/profiles/${enc(call.ids[0]!)}`))],

  ['GET', '/connect/:platform', connect],
  ['GET', '/accounts', listAccounts],
  ['GET', '/accounts/:id', async (call) => envelope('account', accountToV1(await get(call, `/accounts/${enc(call.ids[0]!)}`)))],
  ['PATCH', '/accounts/:id', moveAccount],
  ['DELETE', '/accounts/:id', disconnectAccount],
  [
    'GET',
    '/accounts/:id/instagram/audio',
    async (call) => ({
      audio: (await get(call, `/accounts/${enc(call.ids[0]!)}/sounds`, { type: call.query.audioType, q: call.query.q }))?.data ?? [],
    }),
  ],
  ['GET', '/accounts/:id/instagram/audio/:audioId', (call) => get(call, `/accounts/${enc(call.ids[0]!)}/sounds/${enc(call.ids[1]!)}`)],

  [
    'POST',
    '/media/presign',
    async (call) => {
      const upload = await write(call, 'POST', '/media/uploads', call.body)
      return { uploadUrl: upload.uploadUrl, publicUrl: upload.url, key: upload.id, expiresIn: upload.expiresIn }
    },
  ],

  ['GET', '/posts', listPosts],
  ['POST', '/posts', createPost],
  ['GET', '/posts/:id', async (call) => envelope('post', postToV1(await get(call, `/posts/${enc(call.ids[0]!)}`)))],
  ['PATCH', '/posts/:id', async (call) => envelope('post', postToV1(await updatePost(call)))],
  ['DELETE', '/posts/:id', (call) => write(call, 'DELETE', `/posts/${enc(call.ids[0]!)}`)],
  ['POST', '/posts/:id/unpublish', unpublishPost],

  ['GET', '/inbox/conversations', listConversations],
  ['GET', '/inbox/conversations/:id/messages', listMessages],
  ['POST', '/inbox/conversations/:id/messages', sendMessage],
  ['GET', '/inbox/comments', listCommentedPosts],
  ['GET', '/inbox/comments/:postId', listComments],
  ['POST', '/inbox/comments/:postId', replyToComment],

  ['GET', '/comment-automations', listAutomations('comment', 'automations')],
  ['POST', '/comment-automations', createCommentAutomation],
  ['GET', '/comment-automations/:id', getAutomation('automation')],
  ['PATCH', '/comment-automations/:id', updateCommentAutomation],
  ['DELETE', '/comment-automations/:id', deleteAutomation],
  ['GET', '/workflows', listAutomations('workflow', 'workflows')],
  ['POST', '/workflows', createWorkflow],
  ['GET', '/workflows/:id', getAutomation('workflow')],
  ['PATCH', '/workflows/:id', updateWorkflow],
  ['DELETE', '/workflows/:id', deleteAutomation],
  ['POST', '/workflows/:id/activate', setAutomation('activate')],
  ['POST', '/workflows/:id/pause', setAutomation('pause')],
]

function matchPath(pattern: string, path: string): string[] | null {
  const want = pattern.split('/')
  const have = path.split('/')
  if (want.length !== have.length) return null
  const ids: string[] = []
  for (const [index, segment] of want.entries()) {
    if (segment.startsWith(':')) ids.push(decodeURIComponent(have[index]!))
    else if (segment !== have[index]) return null
  }
  return ids
}

/** Run one operation, named the way the services and the relay name it, against API v2. */
export async function requestZernioV2<T>(req: ZernioRequest, send: SendV2): Promise<T> {
  for (const [method, pattern, handle] of ROUTES) {
    const ids = method === req.method ? matchPath(pattern, req.path) : null
    if (!ids) continue
    const until = Date.now() + (req.timeoutMs ?? DEFAULT_BUDGET_MS)
    const body = isRecord(req.body) ? req.body : {}
    return (await handle({ req, ids, query: compact(req.query ?? {}), body, send, until, deadline: until - ANSWER_MARGIN_MS })) as T
  }
  throw new SocialError(404, 'zernio_operation_unknown', `No Zernio operation for ${req.method} ${req.path}`)
}
