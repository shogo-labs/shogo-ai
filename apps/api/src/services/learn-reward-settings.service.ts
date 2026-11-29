// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The one ops switch for LinkedIn share rewards (SHO-573).
 *
 * A `PlatformSetting`, not an env var: turning the offer off must not need a
 * deploy, and there is no per-learner cap to configure — one switch, on or off.
 *
 * It is also off whenever the LinkedIn app's keys are missing, because a claim
 * could not finish anyway and the course page should say so up front rather
 * than after the learner writes a post.
 *
 * The value is cached for {@link LEARN_REWARDS_CACHE_MS} rather than held in
 * memory for the life of the process: several API replicas serve learn.shogo.ai,
 * and a flip must reach all of them without a restart.
 */

import { LEARN_REWARDS_CACHE_MS, LEARN_REWARDS_SETTING_KEY } from '../config/learn-rewards'

interface SettingsClient {
  platformSetting: {
    findUnique(args: { where: { key: string } }): Promise<{ key: string; value: string } | null>
    upsert(args: {
      where: { key: string }
      create: { key: string; value: string; updatedBy?: string }
      update: { value: string; updatedBy?: string }
    }): Promise<unknown>
    deleteMany(args: { where: { key: string } }): Promise<unknown>
  }
}

let cached: { value: boolean; at: number } | null = null

/** Test seam: the cache is per process, and tests change the setting. */
export function _clearLearnRewardsCacheForTests(): void {
  cached = null
}

/** Whether the LinkedIn app is configured at all. */
export function linkedinConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.LINKEDIN_CLIENT_ID?.trim() && env.LINKEDIN_CLIENT_SECRET?.trim() && env.LINKEDIN_REDIRECT_URI?.trim())
}

/** The persisted switch, ignoring the LinkedIn keys and the cache. */
export async function readLearnRewardsSetting(client?: SettingsClient): Promise<boolean> {
  const db = client ?? (await import('../lib/prisma')).prisma
  const row = await db.platformSetting.findUnique({ where: { key: LEARN_REWARDS_SETTING_KEY } })
  return row?.value === 'true'
}

/**
 * Whether rewards are offered right now: setting on *and* LinkedIn configured.
 * A read failure is "off" — an ops toggle should fail closed.
 */
export async function learnRewardsEnabled(
  client?: SettingsClient,
  options: { now?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<boolean> {
  const env = options.env ?? process.env
  if (!linkedinConfigured(env)) {
    cached = null
    return false
  }
  const now = options.now ?? Date.now()
  if (cached && now - cached.at < LEARN_REWARDS_CACHE_MS) return cached.value
  try {
    const value = await readLearnRewardsSetting(client)
    cached = { value, at: now }
    return value
  } catch {
    cached = null
    return false
  }
}

/** Persist the switch (`PUT /api/admin/settings/learn-rewards`). */
export async function setLearnRewardsEnabled(
  enabled: boolean,
  updatedBy: string,
  client?: SettingsClient,
): Promise<void> {
  const db = client ?? (await import('../lib/prisma')).prisma
  await db.platformSetting.upsert({
    where: { key: LEARN_REWARDS_SETTING_KEY },
    create: { key: LEARN_REWARDS_SETTING_KEY, value: String(enabled), updatedBy },
    update: { value: String(enabled), updatedBy },
  })
  // Every replica pays for one extra read; the flip is instant here.
  cached = { value: enabled, at: Date.now() }
}
