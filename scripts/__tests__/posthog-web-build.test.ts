// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * PostHog only initializes when its public project key is compiled into the
 * Expo web bundle. The API secret alone is insufficient: it enables
 * server-side invite events but leaves browser events and `ph_did` off.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join, resolve } from 'path'

const root = resolve(import.meta.dir, '../..')
const read = (path: string) => readFileSync(join(root, path), 'utf8')

describe('PostHog web build wiring', () => {
  test('Dockerfile accepts and exposes the public project key to Expo', () => {
    const dockerfile = read('apps/mobile/Dockerfile')

    expect(dockerfile).toContain('ARG EXPO_PUBLIC_POSTHOG_API_KEY=')
    expect(dockerfile).toContain('ENV EXPO_PUBLIC_POSTHOG_API_KEY=$EXPO_PUBLIC_POSTHOG_API_KEY')
  })

  test('both the deployed web image and exported static bundle receive the repo secret', () => {
    const deploy = read('.github/workflows/deploy.yml')

    expect(deploy).toContain("format('EXPO_PUBLIC_POSTHOG_API_KEY={0}', secrets.POSTHOG_API_KEY)")
    expect(deploy).toContain('--build-arg EXPO_PUBLIC_POSTHOG_API_KEY="${{ secrets.POSTHOG_API_KEY }}"')
  })
})
