// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * What one shared course pays (SHO-573).
 *
 * One reward per course, never per lesson: a lesson is a self-reported click on
 * learn.shogo.ai, so paying per lesson would pay for clicks. The amount is
 * `$5 × the course's level` from `courseLevel()`, and the department
 * certificates (level 0, off the ladder) pay the base $5.
 *
 * The most one learner can earn is the sum over `LEARN_LESSONS`: $100 on the
 * ladder plus $40 for the eight departments, so $140. `library` is not a
 * lesson course and pays nothing — neither does an unknown id.
 */

import { LEARN_LESSONS } from './learn-gamification'
import { courseLevel } from './learn-levels'

/** Base dollars per level. `courseLevel()` is 0 for the department courses. */
const DOLLARS_PER_LEVEL = 5

/** PlatformSetting key behind the single ops on/off switch. Off unless written. */
export const LEARN_REWARDS_SETTING_KEY = 'learn.rewards_enabled'

/** How long a cached switch value is reused, so flipping it needs no redeploy. */
export const LEARN_REWARDS_CACHE_MS = 30_000

/** LinkedIn counts the post's characters *after* unescaping. */
export const LINKEDIN_POST_MAX_CHARS = 700

/** Pinned `LinkedIn-Version`. LinkedIn rejects a version older than ~12 months. */
export const LINKEDIN_API_VERSION = '202601'

/** Every LinkedIn call is bounded, so a hung request cannot hold the callback. */
export const LINKEDIN_TIMEOUT_MS = 10_000

/** `state` and the member hash get their own derived keys (see learn-token.ts). */
export const LEARN_REWARD_STATE_PURPOSE = 'shogo-learn-reward-state-v1'
export const LEARN_LINKEDIN_MEMBER_PURPOSE = 'shogo-learn-linkedin-member-v1'

/** One signed-in claim attempt may live this long before the learner must restart. */
export const LEARN_REWARD_STATE_TTL_SECONDS = 10 * 60

export const LINKEDIN_AUTHORIZE_URL = 'https://www.linkedin.com/oauth/v2/authorization'
export const LINKEDIN_TOKEN_URL = 'https://www.linkedin.com/oauth/v2/accessToken'
export const LINKEDIN_USERINFO_URL = 'https://api.linkedin.com/v2/userinfo'
export const LINKEDIN_IMAGES_URL = 'https://api.linkedin.com/rest/images'
export const LINKEDIN_POSTS_URL = 'https://api.linkedin.com/rest/posts'

/** OpenID Connect identifies the member for `urn:li:person:<sub>`. */
export const LINKEDIN_SCOPE = 'openid profile w_member_social'

/** Where a finished claim sends the browser: `?reward=<reason>` on the course page. */
export type LearnRewardRedirectReason =
  | 'ok'
  | 'cancelled'
  | 'off'
  | 'linkedin_error'
  | 'linkedin_used'
  | 'grant_failed'
  | 'not_eligible'
  | 'already_claimed'
  | 'bad_state'

/**
 * Dollars this course pays, or null when it pays nothing.
 *
 * `LEARN_LESSONS` is the whole set of lesson courses (the ladder plus the eight
 * departments), and membership in it is what makes an id rewardable. A
 * department course has `courseLevel() === 0`, so `max(1, level)` gives it the
 * base $5 rather than nothing.
 */
export function learnRewardUsd(courseId: string): number | null {
  if (!Object.prototype.hasOwnProperty.call(LEARN_LESSONS, courseId)) return null
  return DOLLARS_PER_LEVEL * Math.max(1, courseLevel(courseId))
}

/** Every course that pays something, in catalog order. */
export function learnRewardCourseIds(): string[] {
  return Object.keys(LEARN_LESSONS)
}

/** A dismissed course page is not a claim. Amounts are whole dollars today but stay numeric. */
export function formatLearnRewardUsd(amountUsd: number): string {
  return Number.isInteger(amountUsd) ? `$${amountUsd}` : `$${amountUsd.toFixed(2)}`
}

/**
 * LinkedIn's "little text" format treats these as markup.
 *
 * An unescaped `(` truncates the post at that character or makes LinkedIn
 * answer 400, so the commentary we send is escaped — and only the commentary:
 * the article's title and description are plain text.
 */
const LINKEDIN_RESERVED = /[\\|{}@[\]()<>#*_~]/g

export function escapeLinkedInCommentary(text: string): string {
  return text.replace(LINKEDIN_RESERVED, (ch) => `\\${ch}`)
}

/** `{ ok }` or the sentence a learner sees when their text cannot be posted. */
export function validLearnRewardText(text: unknown): { ok: true; text: string } | { ok: false; message: string } {
  if (typeof text !== 'string') return { ok: false, message: 'Write a short post to share.' }
  const trimmed = text.trim()
  if (!trimmed) return { ok: false, message: 'Write a short post to share.' }
  if (trimmed.length > LINKEDIN_POST_MAX_CHARS) {
    return { ok: false, message: `Keep the post under ${LINKEDIN_POST_MAX_CHARS} characters.` }
  }
  return { ok: true, text: trimmed }
}

/** The badge share page the post links to, and the thumbnail we upload for it. */
export function learnRewardBadgeSharePath(shareId: string): string {
  return `/share/b/${shareId}`
}

export function learnRewardThumbnailPath(courseId: string): string {
  return `/og/badges/course-${courseId}.png`
}

/** The course page a finished claim returns to. */
export function learnRewardReturnPath(courseId: string, reason: LearnRewardRedirectReason): string {
  return `/courses/${encodeURIComponent(courseId)}/?reward=${reason}`
}
