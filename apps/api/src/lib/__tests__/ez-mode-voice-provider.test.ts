// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-676 — EZ Mode's voice provider resolution.
 *
 * Auto order is GPT-Live → Gemini Live → ElevenLabs, and the admin override
 * wins over all of it. Every surface (cloud `/api/config`, desktop
 * `/api/platform/config`, the voice mint route) reads this one function, so a
 * wrong answer here shows one provider in the panel and opens another.
 */

import { beforeEach, describe, expect, test } from 'bun:test'
import { mock } from 'bun:test'

const keys = { openai: '', google: '' }
const env = { forwarding: false }
const settings = {
  value: null as string | null,
  throws: false,
}

mock.module('../../services/provider-credentials.service', () => ({
  getNativeProviderApiKeySync: (provider: string) =>
    provider === 'openai' ? keys.openai : provider === 'google' ? keys.google : '',
}))

mock.module('../cloud-forwarding', () => ({
  isShogoCloudForwarding: () => env.forwarding,
}))

mock.module('../prisma', () => ({
  prisma: {
    platformSetting: {
      findUnique: async () => {
        if (settings.throws) throw new Error('settings table unavailable')
        return settings.value === null ? null : { key: 'feature.ez_mode_voice_provider', value: settings.value }
      },
    },
  },
}))

const {
  EZ_MODE_VOICE_PROVIDER_KEY,
  defaultEzModeVoiceProvider,
  isEzModeVoiceProvider,
  resolveEzModeVoiceProvider,
} = await import('../ez-mode-voice-provider')

beforeEach(() => {
  keys.openai = ''
  keys.google = ''
  env.forwarding = false
  settings.value = null
  settings.throws = false
})

describe('isEzModeVoiceProvider', () => {
  test('accepts the three providers and rejects anything else', () => {
    for (const value of ['gpt-live', 'gemini-live', 'elevenlabs']) {
      expect(isEzModeVoiceProvider(value)).toBe(true)
    }
    for (const value of ['openai', 'auto', '', null, undefined, 0, {}, ['gpt-live']]) {
      expect(isEzModeVoiceProvider(value)).toBe(false)
    }
  })
})

describe('defaultEzModeVoiceProvider', () => {
  test('picks GPT-Live when an OpenAI key is configured locally', () => {
    keys.openai = 'sk-openai'
    keys.google = 'google-key'
    expect(defaultEzModeVoiceProvider()).toBe('gpt-live')
  })

  test('picks GPT-Live when the desktop forwards to Shogo Cloud', () => {
    env.forwarding = true
    keys.google = 'google-key'
    expect(defaultEzModeVoiceProvider()).toBe('gpt-live')
  })

  test('picks Gemini Live when only a Google key is configured', () => {
    keys.google = 'google-key'
    expect(defaultEzModeVoiceProvider()).toBe('gemini-live')
  })

  test('falls back to ElevenLabs when no live provider is configured', () => {
    expect(defaultEzModeVoiceProvider()).toBe('elevenlabs')
  })
})

describe('resolveEzModeVoiceProvider', () => {
  test('a valid admin override wins over Auto', async () => {
    keys.openai = 'sk-openai'
    settings.value = 'gemini-live'
    expect(await resolveEzModeVoiceProvider()).toEqual({ provider: 'gemini-live', override: 'gemini-live' })
  })

  test('an unknown stored value is ignored and Auto answers', async () => {
    keys.google = 'google-key'
    settings.value = 'openai-realtime'
    expect(await resolveEzModeVoiceProvider()).toEqual({ provider: 'gemini-live', override: null })
  })

  test('a settings read that throws still resolves to Auto', async () => {
    settings.throws = true
    keys.google = 'google-key'
    const consoleError = console.error
    console.error = () => {}
    try {
      expect(await resolveEzModeVoiceProvider()).toEqual({ provider: 'gemini-live', override: null })
    } finally {
      console.error = consoleError
    }
  })

  test('the override key is the feature flag the admin endpoint writes', () => {
    expect(EZ_MODE_VOICE_PROVIDER_KEY).toBe('feature.ez_mode_voice_provider')
  })
})
