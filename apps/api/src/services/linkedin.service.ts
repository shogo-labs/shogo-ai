// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The three LinkedIn calls one reward needs (SHO-573): sign in with OpenID
 * Connect, upload the badge image, publish the post.
 *
 * Two rules hold throughout:
 *  - every request is bounded by {@link LINKEDIN_TIMEOUT_MS}, so a hung call
 *    cannot sit on the callback (the learner is staring at a redirect);
 *  - every failure is `null`, never a throw. The caller only distinguishes
 *    "it worked" from "it didn't", and the learner gets one message either way.
 *
 * The access token is used for this one claim and never stored or logged.
 */

import {
  LINKEDIN_API_VERSION,
  LINKEDIN_AUTHORIZE_URL,
  LINKEDIN_IMAGES_URL,
  LINKEDIN_POSTS_URL,
  LINKEDIN_SCOPE,
  LINKEDIN_TIMEOUT_MS,
  LINKEDIN_TOKEN_URL,
  LINKEDIN_USERINFO_URL,
} from '../config/learn-rewards'
import type { LinkedInPostDraft, LinkedInShareApi } from './learn-reward.service'

/** LinkedIn's REST APIs reject requests without a pinned version + Restli header. */
function restHeaders(accessToken: string, version: string): Record<string, string> {
  return {
    Authorization: `Bearer ${accessToken}`,
    'LinkedIn-Version': version,
    'X-Restli-Protocol-Version': '2.0.0',
    'Content-Type': 'application/json',
  }
}

/**
 * Stand-in used when the LinkedIn app is not configured. `isEnabled()` is false
 * in that case, so no claim ever reaches these methods; it exists so the wiring
 * does not have to be nullable.
 */
export function unconfiguredLinkedInShareApi(): LinkedInShareApi {
  return {
    authorizeUrl: () => '',
    exchangeCode: async () => null,
    readMemberId: async () => null,
    uploadImage: async () => null,
    publishPost: async () => null,
  }
}

export interface LinkedInShareApiConfig {
  clientId: string
  clientSecret: string
  redirectUri: string
  version?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export function createLinkedInShareApi(config: LinkedInShareApiConfig): LinkedInShareApi {
  const version = config.version ?? LINKEDIN_API_VERSION
  const timeoutMs = config.timeoutMs ?? LINKEDIN_TIMEOUT_MS
  const doFetch = config.fetchImpl ?? fetch

  async function timed(url: string, init: RequestInit): Promise<Response | null> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await doFetch(url, { ...init, signal: controller.signal })
    } catch {
      return null
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    authorizeUrl(state) {
      const url = new URL(LINKEDIN_AUTHORIZE_URL)
      url.searchParams.set('response_type', 'code')
      url.searchParams.set('client_id', config.clientId)
      url.searchParams.set('redirect_uri', config.redirectUri)
      url.searchParams.set('scope', LINKEDIN_SCOPE)
      url.searchParams.set('state', state)
      return url.toString()
    },

    async exchangeCode(code) {
      const form = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: config.redirectUri,
        client_id: config.clientId,
        client_secret: config.clientSecret,
      })
      const res = await timed(LINKEDIN_TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      })
      if (!res?.ok) return null
      const body = (await res.json().catch(() => null)) as { access_token?: unknown } | null
      return typeof body?.access_token === 'string' && body.access_token ? body.access_token : null
    },

    async readMemberId(accessToken) {
      const res = await timed(LINKEDIN_USERINFO_URL, {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` },
      })
      if (!res?.ok) return null
      const body = (await res.json().catch(() => null)) as { sub?: unknown } | null
      return typeof body?.sub === 'string' && body.sub ? body.sub : null
    },

    async uploadImage(accessToken, memberId, image) {
      const init = await timed(`${LINKEDIN_IMAGES_URL}?action=initializeUpload`, {
        method: 'POST',
        headers: restHeaders(accessToken, version),
        body: JSON.stringify({ initializeUploadRequest: { owner: `urn:li:person:${memberId}` } }),
      })
      if (!init?.ok) return null
      const body = (await init.json().catch(() => null)) as
        | { value?: { uploadUrl?: unknown; image?: unknown } }
        | null
      const uploadUrl = body?.value?.uploadUrl
      const imageUrn = body?.value?.image
      if (typeof uploadUrl !== 'string' || typeof imageUrn !== 'string') return null

      // The upload URL is pre-authorised; LinkedIn still wants the bearer token.
      const put = await timed(uploadUrl, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/octet-stream' },
        body: image.buffer as ArrayBuffer,
      })
      if (!put?.ok) return null
      return imageUrn
    },

    async publishPost(accessToken, memberId, post: LinkedInPostDraft, thumbnailUrn) {
      const res = await timed(LINKEDIN_POSTS_URL, {
        method: 'POST',
        headers: restHeaders(accessToken, version),
        body: JSON.stringify({
          author: `urn:li:person:${memberId}`,
          commentary: post.commentary,
          visibility: 'PUBLIC',
          distribution: { feedDistribution: 'MAIN_FEED' },
          content: {
            article: {
              source: post.sourceUrl,
              title: post.title,
              description: post.description,
              thumbnail: thumbnailUrn,
            },
          },
          lifecycleState: 'PUBLISHED',
        }),
      })
      if (!res?.ok) return null
      const urn = res.headers.get('x-restli-id')
      return urn ? urn : null
    },
  }
}
