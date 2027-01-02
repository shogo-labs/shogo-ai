// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Zernio's v2 webhook format, turned into the event the rest of this folder reads.
 *
 * A webhook keeps the format of the API version that created it, so the endpoint
 * takes both: the one that exists today goes on sending v1, and one created with
 * v2 can replace it without a deploy. Both give an event the same id, so the two
 * can overlap and an event still counts once.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { commentToV1, postToV1 } from './zernio-v2'

/** Standard Webhooks headers (standardwebhooks.com), which v2 signs with. */
export interface StandardWebhookHeaders {
  id?: string | null
  timestamp?: string | null
  signature?: string | null
}

const MAX_AGE_SECONDS = 5 * 60
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/

/** `whsec_` + base64 is a key; any other secret is used as text. */
function signingKey(secret: string): Buffer {
  const encoded = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : ''
  const isKey = BASE64.test(encoded) && encoded.replace(/=+$/, '').length % 4 !== 1
  return isKey ? Buffer.from(encoded, 'base64') : Buffer.from(secret, 'utf8')
}

export function verifyStandardWebhook(args: {
  rawBody: string
  headers: StandardWebhookHeaders
  secret: string | null | undefined
  now?: number
}): boolean {
  const { id, timestamp, signature } = args.headers
  if (!args.secret || !id || !timestamp || !signature) return false
  const age = Math.abs((args.now ?? Date.now()) / 1000 - Number(timestamp))
  if (!(age <= MAX_AGE_SECONDS)) return false
  const expected = createHmac('sha256', signingKey(args.secret)).update(`${id}.${timestamp}.${args.rawBody}`).digest()
  return signature.split(' ').some((entry) => {
    const [version, value = ''] = entry.split(',')
    const given = Buffer.from(value, 'base64')
    return version === 'v1' && given.length === expected.length && timingSafeEqual(given, expected)
  })
}

export function isV2Event(payload: any): boolean {
  return payload?.apiVersion === 2 && !!payload?.data?.object
}

/** v2 writes the event's UUID as `evt_` and 32 hex digits; v1 wrote it plain. */
export function eventIdToV1(id: string): string {
  const hex = /^evt_([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12})$/.exec(id)
  return hex ? hex.slice(1).join('-') : id
}

/** Which of our rows a v2 event belongs to, for the events that do not carry the profile's `externalId`. */
export interface ZernioEventOwner {
  zernioProfileId?: string
  zernioAccountId?: string
  zernioResourceId?: string
  zernioPostId?: string
}

export function eventOwner(payload: any): ZernioEventOwner {
  const object = payload?.data?.object ?? {}
  const isAccount = typeof payload?.type === 'string' && payload.type.startsWith('account.')
  return {
    zernioProfileId: object.profileId ?? object.platforms?.[0]?.profileId ?? undefined,
    zernioAccountId: object.accountId ?? (isAccount ? object.id : undefined),
    zernioResourceId: object.automationId,
    zernioPostId: typeof payload?.type === 'string' && payload.type.startsWith('post.') ? object.id : undefined,
  }
}

function commentBlock(object: any, data: any) {
  const comment = commentToV1(object)
  return {
    ...comment,
    id: object.platformCommentId ?? decodeURIComponent(String(object.id).split(':').pop()!),
    text: object.message,
    platform: object.platform ?? data.account?.platform,
    author: { ...object.from, isOwnAccount: object.from?.isOwner === true },
    postId: data.post?.id,
    platformPostId: data.post?.platformPostId,
    createdAt: object.createdTime,
    isReply: !!object.parentId,
    parentCommentId: comment.parentId ?? null,
  }
}

function messageBlock(type: string, object: any, data: any) {
  return {
    ...object,
    ...data.attribution,
    id: data.zernioMessageId ?? object.id,
    platformMessageId: object.id,
    conversationId: object.conversationId ?? data.conversation?.id,
    text: object.message,
    direction: object.direction ?? (type === 'message.received' ? 'incoming' : 'outgoing'),
    sender: data.sender ?? { id: object.senderId, name: object.senderName },
  }
}

/** The blocks v1 put at the root of the body, by the first word of the event. */
function blocksOf(type: string, data: any): Record<string, unknown> {
  const { object } = data
  if (type.startsWith('workflow.run.')) return { run: object }
  switch (type.split('.')[0]) {
    case 'comment':
      return { comment: commentBlock(object, data), post: data.post }
    case 'message':
      return { message: messageBlock(type, object, data), conversation: data.conversation }
    case 'conversation':
      return {
        conversation: object,
        account: { id: object.accountId, platform: object.platform, username: object.accountUsername },
      }
    case 'account':
      return { account: object }
    case 'post':
      // A cut post stays without `platforms`, which is how its reader knows to fetch it.
      return { post: object.platforms ? postToV1(object) : object }
    default:
      return { data }
  }
}

/**
 * Zernio cuts `data.object` down to its ids when a body passes 10,000
 * characters. A message or a comment then lands without its text until the next
 * inbox sync, and `webhooks.ts` reads a cut post back.
 */
export function eventToV1(payload: any): any {
  const { data } = payload
  return {
    ...(data.account ? { account: data.account } : {}),
    ...blocksOf(payload.type, data),
    id: eventIdToV1(payload.id),
    event: payload.type,
    timestamp: payload.createdAt,
    ...(data.profile ? { profiles: [data.profile] } : {}),
  }
}
