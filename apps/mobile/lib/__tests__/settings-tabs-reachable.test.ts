// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Every Settings tab is reachable from a nav list (SHO-678).
 *
 * SHO-631 built Settings → Backup & export → Move workspace, and for a week
 * nobody could open it on desktop: `settings.tsx` rendered `activeTab ===
 * "data"` but no sidebar or tab bar offered it, so the only way in was the
 * `?tab=data` URL an Electron window has no bar for. This test reads the page's
 * real render branches and the real nav builders, so a tab that is rendered but
 * never listed fails here instead of shipping invisible.
 *
 * A tab that redirects elsewhere has no nav entry on purpose — those are the
 * only allow-listed ids, each with the reason.
 */

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  settingsSidebarSections,
  settingsTabBarIds,
  type SettingsNavOptions,
} from '../settings-tabs'

const SETTINGS_SOURCE = join(import.meta.dir, '..', '..', 'app', '(app)', 'settings.tsx')

/** Tab ids settings.tsx renders a tab body for. */
function renderedTabIds(): string[] {
  const source = readFileSync(SETTINGS_SOURCE, 'utf8')
  const ids = new Set<string>()
  for (const match of source.matchAll(/activeTab === "([a-z-]+)"/g)) ids.add(match[1]!)
  return [...ids].sort()
}

/** Desktop sidebar ids across local/cloud and desktop/web. */
function sidebarIds(options: SettingsNavOptions): string[] {
  return settingsSidebarSections(options).flatMap((section) => section.items)
}

const DESKTOP_MODES: SettingsNavOptions[] = [
  { localMode: false, showBilling: true, isDesktop: true, teamChat: true, showPeople: true, platform: 'darwin' },
  { localMode: true, showBilling: false, isDesktop: true, teamChat: true, showPeople: false, platform: 'darwin' },
  { localMode: false, showBilling: true, isDesktop: false, teamChat: true, showPeople: true, platform: 'web' },
  { localMode: true, showBilling: false, isDesktop: false, teamChat: true, showPeople: false, platform: 'web' },
]

const reachableSidebarIds = new Set(DESKTOP_MODES.flatMap(sidebarIds))

/**
 * The tab Settings opens on with no (or an unknown) `?tab=`, so it is reachable
 * without a nav item — the sidebar's workspace header opens it too.
 */
const DEFAULT_TAB = 'workspace'

/**
 * Rendered ids that are not nav destinations. Analytics moved to its own
 * screen and its old `?tab=` links redirect, so it has no Settings entry.
 */
const ALLOWED: Record<string, string> = {
  analytics: 'redirects to the Analytics screen',
  costs: 'redirects to the Analytics screen',
}

describe('every Settings tab is reachable from a nav list', () => {
  test('the page still renders the tabs this guard reads', () => {
    const ids = renderedTabIds()
    expect(ids).toContain('data')
    expect(ids).toContain('workspace')
  })

  test('every tab settings.tsx renders appears in a sidebar for some mode', () => {
    const unreachable = renderedTabIds().filter(
      (id) => id !== DEFAULT_TAB && !reachableSidebarIds.has(id) && !(id in ALLOWED),
    )
    expect(unreachable).toEqual([])
  })

  test('the allow-list only names tabs that redirect away', () => {
    const rendered = new Set(renderedTabIds())
    for (const id of Object.keys(ALLOWED)) expect(rendered.has(id)).toBe(false)
  })

  test('Backup & export is in the desktop sidebar in both local and cloud mode', () => {
    expect(sidebarIds({ localMode: true, showBilling: false, isDesktop: true })).toContain('data')
    expect(sidebarIds({ localMode: false, showBilling: true, isDesktop: true })).toContain('data')
    expect(sidebarIds({ localMode: true, showBilling: false, isDesktop: true, teamChat: false })).toContain(
      'data',
    )
  })

  test('the narrow tab bar lists Backup & export in both modes, desktop and web', () => {
    for (const isDesktop of [true, false]) {
      expect(
        settingsTabBarIds({ localMode: true, showBilling: false, isDesktop, platform: 'web' }),
      ).toContain('data')
      expect(
        settingsTabBarIds({ localMode: false, showBilling: true, isDesktop, platform: 'web' }),
      ).toContain('data')
    }
  })
})
