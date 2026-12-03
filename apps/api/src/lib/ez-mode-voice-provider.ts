// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * EZ Mode's live voice provider: the admin override or the instance default.
 *
 * Every surface that needs the answer — `/api/config` (cloud), `/api/platform/config`
 * (desktop) and the voice route that mints the session — goes through this one
 * function, so a customer's EZ Mode can never show one provider in its config
 * and open a session on another.
 */

import { prisma } from './prisma'
import { isShogoCloudForwarding } from './cloud-forwarding'
import { getNativeProviderApiKeySync } from '../services/provider-credentials.service'

export type EzModeVoiceProvider = 'gpt-live' | 'gemini-live' | 'elevenlabs'

export const EZ_MODE_VOICE_PROVIDER_KEY = 'feature.ez_mode_voice_provider'

export function isEzModeVoiceProvider(value: unknown): value is EzModeVoiceProvider {
  return value === 'gpt-live' || value === 'gemini-live' || value === 'elevenlabs'
}

/**
 * Auto order: GPT-Live first (an OpenAI key locally, or a connected cloud that
 * holds one), then Gemini Live once a Google key is configured, then the
 * ElevenLabs transport every instance already had.
 */
export function defaultEzModeVoiceProvider(): EzModeVoiceProvider {
  if (getNativeProviderApiKeySync('openai') || isShogoCloudForwarding()) return 'gpt-live'
  if (getNativeProviderApiKeySync('google')) return 'gemini-live'
  return 'elevenlabs'
}

export interface ResolvedEzModeVoiceProvider {
  /** What EZ Mode actually runs on. */
  provider: EzModeVoiceProvider
  /** The admin's choice, or null when Auto is in effect. */
  override: EzModeVoiceProvider | null
}

export async function resolveEzModeVoiceProvider(): Promise<ResolvedEzModeVoiceProvider> {
  let override: EzModeVoiceProvider | null = null
  try {
    const row = await prisma.platformSetting.findUnique({ where: { key: EZ_MODE_VOICE_PROVIDER_KEY } })
    if (isEzModeVoiceProvider(row?.value)) override = row.value
  } catch (error) {
    // A settings read must never take voice down; Auto is the fallback.
    console.error('[Voice] failed to read the EZ Mode voice provider:', error)
  }
  return { provider: override ?? defaultEzModeVoiceProvider(), override }
}
