// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-676 acceptance — the Live relay socket exists on every API composer.
 *
 * QA round 1 found the relay wired into `server.ts` only. `entry.ts` boots
 * `local-server.ts` on desktop, EZ Mode voice is mounted there and `/api/ai` is
 * LOCAL_ONLY, so a desktop minted a socket URL that nothing upgraded. The
 * composers are discovered rather than listed so a third one cannot slip
 * through, the same way the terminal-pin acceptance test works (SHO-107).
 */

import { describe, expect, test } from 'bun:test'
import { readdirSync, readFileSync } from 'fs'
import { join } from 'path'

interface Composer {
  file: string
  source: string
  lines: string[]
}

/** Top-level API entrypoints that dispatch a `live-relay` socket. */
function liveRelayComposers(): Composer[] {
  const srcDir = join(import.meta.dir, '..')
  const out: Composer[] = []
  for (const entry of readdirSync(srcDir)) {
    if (!entry.endsWith('.ts')) continue
    const source = readFileSync(join(srcDir, entry), 'utf8')
    if (!source.includes('isLiveRelayData(') || !source.includes('liveRelayOpen(')) continue
    out.push({ file: entry, source, lines: source.split('\n') })
  }
  return out
}

describe('SHO-676 — the Live relay is mounted on every composer', () => {
  test('cloud and desktop composers are both discovered', () => {
    expect(liveRelayComposers().map((c) => c.file).sort()).toEqual(['local-server.ts', 'server.ts'])
  })

  test('each composer upgrades the socket through the shared helper', () => {
    for (const { file, source } of liveRelayComposers()) {
      expect(source, `${file} must call upgradeLiveRelaySocket`).toContain('upgradeLiveRelaySocket(')
      expect(source, `${file} must handle the not-a-live-socket sentinel`).toContain('NOT_LIVE_RELAY')
    }
  })

  test('each composer dispatches open, message and close for a live relay socket', () => {
    const offenders: string[] = []
    for (const { file, lines } of liveRelayComposers()) {
      for (const [index, line] of lines.entries()) {
        const call = /(liveRelayOpen|liveRelayMessage|liveRelayClose)\(ws/.exec(line)
        if (!call) continue
        const window = lines.slice(Math.max(0, index - 12), index + 13).join('\n')
        if (!window.includes('isLiveRelayData(ws.data)')) {
          offenders.push(`${file}:${index + 1} ${line.trim()}`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  test('the upgrade runs before the Hono app sees the request', () => {
    for (const { file, source } of liveRelayComposers()) {
      const upgrade = source.indexOf('upgradeLiveRelaySocket(')
      const appFetch = source.indexOf('app.fetch(req')
      expect(upgrade, `${file} never upgrades`).toBeGreaterThan(-1)
      // A socket handed to Hono is answered as an HTTP request and never opens.
      expect(upgrade, `${file} upgrades only after app.fetch`).toBeLessThan(appFetch)
    }
  })

  test('the socket URL the voice route hands a browser is the path the helper upgrades', async () => {
    const { LIVE_SESSIONS_WS_PATH } = await import('../lib/live-ws-upgrade')
    const source = readFileSync(join(import.meta.dir, '..', 'routes', 'voice.ts'), 'utf8')
    expect(source).toContain(LIVE_SESSIONS_WS_PATH)
  })
})
