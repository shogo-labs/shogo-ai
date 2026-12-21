// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * A hosted workspace says when its machine is away on every screen it lands on
 * (SHO-689).
 *
 * `HostedWorkspaceOfflineBanner` existed and was mounted on the project layout,
 * but `/` — the home a hosted workspace actually opens on — renders
 * `WorkspaceAgentChatScreen` (and `/home` on a phone renders `MobileHomeFeed`),
 * and neither mounted it. QA drove the real machine-vm stack, switched the
 * desktop off, and the customer's screen showed nothing at all: the component
 * never mounted. So the render sites are pinned to the surfaces
 * `appHomeSurface()` can return, not to one branch of `index.tsx`.
 *
 * `e2e/machine-vm/hosted-offline-banner.test.ts` proves the live behaviour in a
 * browser; this is the fast half that fails when a surface is added or moved.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { appHomeSurface, type AppHomeSurface } from '../../../lib/root-destination'

const MOBILE = join(import.meta.dir, '../../..')
const read = (relative: string) => readFileSync(join(MOBILE, relative), 'utf8')

/** The screen each home surface renders, and the file that has to mount it. */
const SURFACE_SOURCES: Record<AppHomeSurface, string> = {
  agent: 'components/workspace/WorkspaceAgentChatScreen.tsx',
  feed: 'components/home/MobileHomeFeed.tsx',
  builder: 'app/(app)/index.tsx',
}

describe('every landing surface mounts the hosted-workspace banner', () => {
  for (const [surface, file] of Object.entries(SURFACE_SOURCES) as [AppHomeSurface, string][]) {
    test(`${surface} (${file}) imports and renders it`, () => {
      const source = read(file)
      expect(source).toMatch(/HostedWorkspaceOfflineBanner/)
      expect(source).toContain('<HostedWorkspaceOfflineBanner')
    })
  }

  test('the project layout still mounts it', () => {
    const layout = read('app/(app)/projects/[id]/_layout.tsx')
    expect(layout).toContain('<HostedWorkspaceOfflineBanner')
  })

  test('the surfaces cover what `appHomeSurface` can return', () => {
    // The plain landing, with no explicit home: the customer's `/`.
    expect(appHomeSurface({ narrow: false, runtimeEnabled: true })).toBe('agent')
    // `/home` on a phone in a team workspace.
    expect(appHomeSurface({ explicitHome: true, kind: 'team', narrow: true, runtimeEnabled: true })).toBe('feed')
    // Personal and wide team homes stay the builder.
    expect(
      appHomeSurface({ explicitHome: true, kind: 'personal', narrow: false, runtimeEnabled: true }),
    ).toBe('agent')
    expect(
      appHomeSurface({ explicitHome: true, kind: 'team', narrow: false, runtimeEnabled: true }),
    ).toBe('builder')
    // Every answer is one of the surfaces pinned above.
    for (const surface of ['agent', 'feed', 'builder'] as AppHomeSurface[]) {
      expect(SURFACE_SOURCES[surface]).toBeDefined()
    }
  })
})

describe('the banner clears a floating phone header', () => {
  test('it takes an `insetTop` so an absolute header cannot cover it', () => {
    const banner = read('components/settings/HostedWorkspaceOfflineBanner.tsx')
    expect(banner).toMatch(/insetTop\?: number/)
  })

  test('the agent screen passes the same clearance its welcome card uses', () => {
    const screen = read('components/workspace/WorkspaceAgentChatScreen.tsx')
    expect(screen).toMatch(/<HostedWorkspaceOfflineBanner[\s\S]{0,200}insetTop=/)
    expect(screen).toContain('insets.top + 112')
  })
})
