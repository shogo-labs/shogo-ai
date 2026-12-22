// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Finish a course, share it on LinkedIn, get Shogo credit (SHO-573).
 *
 * The proof is the post itself: we publish it through LinkedIn's API and keep
 * the post URN it returns, so a reward exists only for a share that happened.
 * Two things make that safe:
 *
 *  - the `state` we sign for the claim carries the learner, the course and the
 *    post text, so the callback cannot be re-pointed — a forwarded authorize
 *    link posts on the *forwardee's* account only if they are the learner the
 *    state was issued to, and otherwise nothing is posted;
 *  - `learn_rewards` is unique on `(userId, courseId)` and on
 *    `(linkedinMemberHash, courseId)`, so neither a second callback nor a
 *    second Shogo account can be paid twice for the same course.
 *
 * Everything the flow talks to is injected ({@link LearnRewardEnv}): the
 * acceptance tests run the whole refund-free path with a fake LinkedIn and a
 * fake ledger, so no test can spend money or call the network.
 */

import { randomBytes } from 'node:crypto'
import {
  escapeLinkedInCommentary,
  learnRewardReturnPath,
  learnRewardThumbnailPath,
  learnRewardUsd,
  validLearnRewardText,
  type LearnRewardRedirectReason,
} from '../config/learn-rewards'
import { learnLinkedinMemberHashes, mintLearnRewardState, verifyLearnRewardState } from '../lib/learn-token'

/**
 * `ShogoCreditHomeRegionUnavailableError.code` (SHO-639), matched by value so
 * this module keeps its injected-everything shape and never imports prisma.
 */
const HOME_REGION_UNAVAILABLE = 'shogo_credit_home_region_unavailable'

export interface LearnRewardRow {
  id: string
  userId: string
  courseId: string
  amountUsd: number
  workspaceId: string
  linkedinMemberHash: string
  linkedinPostUrn: string
  status: string
  createdAt: Date
}

export interface NewLearnReward {
  userId: string
  courseId: string
  amountUsd: number
  workspaceId: string
  linkedinMemberHash: string
  linkedinPostUrn: string
}

export type LearnRewardRefusalCode =
  | 'rewards_off'
  | 'signed_out'
  | 'email_unverified'
  | 'not_rewardable'
  | 'not_completed'
  | 'no_wallet'
  | 'trust_hold'
  | 'already_claimed'

export interface LearnRewardRefusal {
  status: 400 | 401 | 403 | 404 | 409 | 503
  code: LearnRewardRefusalCode
  message: string
}

/** The post as LinkedIn's `/rest/posts` wants it, minus the author and the image URN. */
export interface LinkedInPostDraft {
  commentary: string
  sourceUrl: string
  title: string
  description: string
}

/**
 * LinkedIn's two flows plus the two uploads. Every method returns null on any
 * failure (status, timeout, malformed body) so the caller never has to parse an
 * error shape; nothing here throws.
 */
export interface LinkedInShareApi {
  /** `https://www.linkedin.com/oauth/v2/authorization?...` for one signed state. */
  authorizeUrl(state: string): string
  /** `POST /oauth/v2/accessToken` → bearer token, used for this claim only. */
  exchangeCode(code: string): Promise<string | null>
  /** `GET /v2/userinfo` → the member's OIDC `sub`. */
  readMemberId(accessToken: string): Promise<string | null>
  /** `POST /rest/images?action=initializeUpload` + `PUT` the bytes → image URN. */
  uploadImage(accessToken: string, memberId: string, image: Uint8Array): Promise<string | null>
  /** `POST /rest/posts` → the post URN from `x-restli-id`. */
  publishPost(accessToken: string, memberId: string, post: LinkedInPostDraft, thumbnailUrn: string): Promise<string | null>
}

export interface LearnRewardEnv {
  now(): number
  /** The ops switch and the presence of the LinkedIn keys, cached for ~30s. */
  isEnabled(): Promise<boolean>
  getLearner(userId: string): Promise<{ id: string; emailVerified: boolean } | null>
  /** `findSignupCreditWorkspaceId` — the wallet signup credit uses. */
  creditWorkspaceId(userId: string): Promise<string | null>
  /** `getBillingWorkspaceTrustHold` — non-null means the account is held. */
  trustHold(workspaceId: string, userId: string): Promise<string | null>
  /** `computeLearnStats(...).coursesCompleted` — the same source that awards the badge. */
  coursesCompleted(userId: string): Promise<string[]>
  courseTitle(courseId: string): string | null
  findReward(userId: string, courseId: string): Promise<LearnRewardRow | null>
  findRewardByMember(memberHash: string, courseId: string): Promise<LearnRewardRow | null>
  listRewards(userId: string): Promise<LearnRewardRow[]>
  /**
   * Insert the row and grant the credit in one transaction. A unique-key race is
   * resolved by reading the existing row, so calling it twice pays once.
   */
  grantReward(input: NewLearnReward): Promise<{ reward: LearnRewardRow; created: boolean }>
  /** Absolute badge share URL the post links to (the server builds it, never the browser). */
  badgeShareUrl(userId: string, courseId: string): Promise<string>
  /** The 1200×627 badge preview, fetched from the learn origin. */
  thumbnail(courseId: string): Promise<Uint8Array | null>
  linkedin: LinkedInShareApi
  log(event: string, detail: Record<string, unknown>): void
}

type Eligible = { ok: true; amountUsd: number; workspaceId: string }
type Refused = { ok: false; refusal: LearnRewardRefusal }

const TRUST_MESSAGE = 'This account needs to finish verification before it can earn credit.'

/**
 * Every rule the card lists, in one place, because the callback re-runs all of
 * them: a claim that was eligible when it started can stop being eligible while
 * the learner is on LinkedIn.
 *
 * Status codes: 401 signed out, 404 course pays nothing, 409 already claimed,
 * 503 rewards off, 403 everything else.
 */
export async function checkLearnRewardEligibility(
  env: LearnRewardEnv,
  params: { userId: string; courseId: string },
): Promise<Eligible | Refused> {
  if (!(await env.isEnabled())) {
    return { ok: false, refusal: { status: 503, code: 'rewards_off', message: 'Sharing rewards are not available right now.' } }
  }
  const learner = await env.getLearner(params.userId)
  if (!learner) return { ok: false, refusal: { status: 401, code: 'signed_out', message: 'Sign in with your Shogo account.' } }
  if (!learner.emailVerified) {
    return { ok: false, refusal: { status: 403, code: 'email_unverified', message: 'Verify your email address first.' } }
  }
  const amountUsd = learnRewardUsd(params.courseId)
  if (amountUsd === null) {
    return { ok: false, refusal: { status: 404, code: 'not_rewardable', message: 'This course does not pay a reward.' } }
  }
  const completed = await env.coursesCompleted(params.userId)
  if (!completed.includes(params.courseId)) {
    return { ok: false, refusal: { status: 403, code: 'not_completed', message: 'Finish every lesson of this course first.' } }
  }
  const workspaceId = await env.creditWorkspaceId(params.userId)
  if (!workspaceId) {
    return { ok: false, refusal: { status: 403, code: 'no_wallet', message: 'This account has no workspace to pay the credit into.' } }
  }
  const hold = await env.trustHold(workspaceId, params.userId)
  if (hold) return { ok: false, refusal: { status: 403, code: 'trust_hold', message: TRUST_MESSAGE } }
  if (await env.findReward(params.userId, params.courseId)) {
    return { ok: false, refusal: { status: 409, code: 'already_claimed', message: 'You have already claimed this reward.' } }
  }
  return { ok: true, amountUsd, workspaceId }
}

export type StartLearnRewardResult =
  | { ok: true; url: string }
  | { ok: false; status: 400 | 401 | 403 | 404 | 409 | 503; code: string; message: string }

/** `POST /api/learn/reward/start` — every check first, then LinkedIn's authorize URL. */
export async function startLearnReward(
  env: LearnRewardEnv,
  params: { userId: string; courseId: unknown; text: unknown },
): Promise<StartLearnRewardResult> {
  const courseId = typeof params.courseId === 'string' ? params.courseId : ''
  if (!courseId) return { ok: false, status: 404, code: 'not_rewardable', message: 'This course does not pay a reward.' }
  if (learnRewardUsd(courseId) === null) {
    return { ok: false, status: 404, code: 'not_rewardable', message: 'This course does not pay a reward.' }
  }
  const text = validLearnRewardText(params.text)
  if (!text.ok) return { ok: false, status: 400, code: 'bad_text', message: text.message }

  const eligibility = await checkLearnRewardEligibility(env, { userId: params.userId, courseId })
  if (!eligibility.ok) {
    const { status, code, message } = eligibility.refusal
    return { ok: false, status, code, message }
  }

  const nonce = randomBytes(16).toString('hex')
  const state = mintLearnRewardState({ userId: params.userId, courseId, text: text.text, nonce }, env.now())
  env.log('learn_reward_started', { userId: params.userId, courseId, nonce })
  return { ok: true, url: env.linkedin.authorizeUrl(state) }
}

export interface CompleteLearnRewardParams {
  /** The learner the callback's own cookie resolves to — not the state's. */
  userId: string
  code: string | null
  state: string | null
  /** LinkedIn's `error` query parameter (`user_cancelled_login`, …). */
  error: string | null
}

export interface CompleteLearnRewardResult {
  reason: LearnRewardRedirectReason
  courseId: string
  /** Present for `ok` (including an idempotent repeat) — the live post. */
  postUrl: string | null
  amountUsd: number | null
}

function postUrlFor(urn: string): string {
  return `https://www.linkedin.com/feed/update/${encodeURIComponent(urn)}`
}

/**
 * `GET /api/learn/linkedin/callback`.
 *
 * Returns a redirect reason rather than a body: the browser is coming back from
 * LinkedIn and belongs on the course page. Nothing is written until the post is
 * live, so every LinkedIn failure leaves no row and no credit.
 */
export async function completeLearnReward(
  env: LearnRewardEnv,
  params: CompleteLearnRewardParams,
): Promise<CompleteLearnRewardResult> {
  const state = verifyLearnRewardState(params.state, env.now())
  if (!state) {
    env.log('learn_reward_bad_state', { userId: params.userId, reason: 'unverifiable' })
    return { reason: 'bad_state', courseId: '', postUrl: null, amountUsd: null }
  }
  const { courseId } = state

  // The state names the learner who started the claim. A callback from anyone
  // else must post nothing: otherwise a forwarded link would post on the
  // forwardee's LinkedIn while the sender got paid.
  if (state.userId !== params.userId) {
    env.log('learn_reward_bad_state', { userId: params.userId, stateUserId: state.userId, courseId, reason: 'wrong_learner' })
    return { reason: 'bad_state', courseId, postUrl: null, amountUsd: null }
  }

  if (params.error) {
    env.log('learn_reward_cancelled', { userId: params.userId, courseId, error: params.error })
    return { reason: 'cancelled', courseId, postUrl: null, amountUsd: null }
  }

  // A repeat claim is a success, not a refusal: the course page re-offers the
  // claim after a grant failure, and the second visit must be able to pay.
  const existing = await env.findReward(params.userId, courseId)
  if (existing) {
    env.log('learn_reward_repeat', { userId: params.userId, courseId, rewardId: existing.id })
    return { reason: 'ok', courseId, postUrl: postUrlFor(existing.linkedinPostUrn), amountUsd: existing.amountUsd }
  }

  if (!(await env.isEnabled())) {
    return { reason: 'off', courseId, postUrl: null, amountUsd: null }
  }
  if (!params.code) {
    env.log('learn_reward_linkedin_error', { userId: params.userId, courseId, at: 'code' })
    return { reason: 'linkedin_error', courseId, postUrl: null, amountUsd: null }
  }

  const accessToken = await env.linkedin.exchangeCode(params.code)
  if (!accessToken) {
    env.log('learn_reward_linkedin_error', { userId: params.userId, courseId, at: 'token' })
    return { reason: 'linkedin_error', courseId, postUrl: null, amountUsd: null }
  }
  const memberId = await env.linkedin.readMemberId(accessToken)
  if (!memberId) {
    env.log('learn_reward_linkedin_error', { userId: params.userId, courseId, at: 'userinfo' })
    return { reason: 'linkedin_error', courseId, postUrl: null, amountUsd: null }
  }
  const [memberHash, ...earlierMemberHashes] = learnLinkedinMemberHashes(memberId)

  // One LinkedIn account may earn a course once, whichever Shogo account posts
  // it. Checked before the upload so a refused claim never publishes anything.
  // Rewards stored before a secret rotation carry the member's earlier hash.
  let sameMember: LearnRewardRow | null = null
  for (const hash of [memberHash, ...earlierMemberHashes]) {
    sameMember = await env.findRewardByMember(hash, courseId)
    if (sameMember) break
  }
  if (sameMember && sameMember.userId !== params.userId) {
    env.log('learn_reward_linkedin_used', { userId: params.userId, courseId })
    return { reason: 'linkedin_used', courseId, postUrl: null, amountUsd: null }
  }

  const eligibility = await checkLearnRewardEligibility(env, { userId: params.userId, courseId })
  if (!eligibility.ok) {
    env.log('learn_reward_not_eligible', { userId: params.userId, courseId, code: eligibility.refusal.code })
    return { reason: 'not_eligible', courseId, postUrl: null, amountUsd: null }
  }

  const image = await env.thumbnail(courseId)
  if (!image) {
    env.log('learn_reward_linkedin_error', { userId: params.userId, courseId, at: 'thumbnail_fetch' })
    return { reason: 'linkedin_error', courseId, postUrl: null, amountUsd: null }
  }
  const thumbnailUrn = await env.linkedin.uploadImage(accessToken, memberId, image)
  if (!thumbnailUrn) {
    env.log('learn_reward_linkedin_error', { userId: params.userId, courseId, at: 'image' })
    return { reason: 'linkedin_error', courseId, postUrl: null, amountUsd: null }
  }

  const title = env.courseTitle(courseId) ?? courseId
  const draft: LinkedInPostDraft = {
    commentary: escapeLinkedInCommentary(state.text),
    sourceUrl: await env.badgeShareUrl(params.userId, courseId),
    title: `${title} graduate`,
    description: `Every lesson of ${title} is done. The badge is verified by Shogo.`,
  }
  const postUrn = await env.linkedin.publishPost(accessToken, memberId, draft, thumbnailUrn)
  if (!postUrn) {
    env.log('learn_reward_linkedin_error', { userId: params.userId, courseId, at: 'post' })
    return { reason: 'linkedin_error', courseId, postUrl: null, amountUsd: null }
  }

  try {
    const { reward, created } = await env.grantReward({
      userId: params.userId,
      courseId,
      amountUsd: eligibility.amountUsd,
      workspaceId: eligibility.workspaceId,
      linkedinMemberHash: memberHash,
      linkedinPostUrn: postUrn,
    })
    env.log(created ? 'learn_reward_claimed' : 'learn_reward_repeat', {
      userId: params.userId,
      courseId,
      rewardId: reward.id,
      amountUsd: reward.amountUsd,
      postUrn,
    })
    return { reason: 'ok', courseId, postUrl: postUrlFor(reward.linkedinPostUrn), amountUsd: reward.amountUsd }
  } catch (err: any) {
    // The post is live and cannot be taken back, so the row and the credit are
    // lost here — logged with the URN so ops can grant it by hand. A retry from
    // the course page hits the dedupe paths above and pays then.
    env.log('learn_reward_grant_failed', {
      userId: params.userId,
      courseId,
      postUrn,
      error: err?.message ?? String(err),
      // The wallet's home region could not take the write: nothing was written
      // anywhere (a forwarding caller never falls back locally), so ops can tell
      // this apart from a DB failure and retry it once the region is back.
      ...(err?.code === HOME_REGION_UNAVAILABLE ? { homeRegion: 'unavailable' } : {}),
    })
    return { reason: 'grant_failed', courseId, postUrl: postUrlFor(postUrn), amountUsd: null }
  }
}

/** Where the callback sends the browser, on an origin the learn cookie allows. */
export function learnRewardRedirectUrl(origin: string, reason: LearnRewardRedirectReason, courseId: string): string {
  const path = courseId ? learnRewardReturnPath(courseId, reason) : `/courses/?reward=${reason}`
  return new URL(path, origin).toString()
}

/** The badge preview the post uploads; a 1200×627 PNG lives at this path for every course. */
export function learnRewardThumbnailUrl(origin: string, courseId: string): string {
  return new URL(learnRewardThumbnailPath(courseId), origin).toString()
}

/** `{ courseId: { amountUsd, claimedAt, postUrl } }` for `/me`. */
export function learnRewardSummary(
  rows: LearnRewardRow[],
): Record<string, { amountUsd: number; claimedAt: string; postUrl: string }> {
  const out: Record<string, { amountUsd: number; claimedAt: string; postUrl: string }> = {}
  for (const row of rows) {
    if (row.status !== 'granted') continue
    out[row.courseId] = {
      amountUsd: row.amountUsd,
      claimedAt: row.createdAt.toISOString(),
      postUrl: postUrlFor(row.linkedinPostUrn),
    }
  }
  return out
}
