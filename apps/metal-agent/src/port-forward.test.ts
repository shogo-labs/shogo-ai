// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * SHO-699 — the forward allocator's two leak paths.
 *
 * 1. A freed port is quarantined for `fwdPortQuarantineMs`, because freeing it
 *    does not expire the conntrack entries that already chose it, nor the API's
 *    cached URL for the project that held it.
 * 2. Allocation is round-robin, so the lowest freed port is not the next one
 *    handed out.
 * 3. Freeing a port flushes its conntrack entries (best-effort, via `conntrack`).
 * 4. `reconcile()` enforces the invariant: one forward per assigned VM, no two
 *    forwards on one port, no forward to a guest that is not assigned.
 */

import { describe, test, expect, beforeEach } from 'bun:test'
import { mkdtempSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { PortForward } from './port-forward'

const BASE = 20000
const SPAN = 8

function makeCfg(overrides: Partial<any> = {}) {
  return {
    publicHost: '203.0.113.9',
    fwdPortBase: BASE,
    fwdPortSpan: SPAN,
    guestPort: 8080,
    fwdAllowCidr: '',
    fwdPortQuarantineMs: 120_000,
    runDir: mkdtempSync(join(tmpdir(), 'fwd-test-')),
    ...overrides,
  } as any
}

interface Harness {
  fwd: PortForward
  commands: Array<{ file: string; args: string[] }>
  clock: { now: number }
  kernel: string[]
}

/** A PortForward with a fake kernel: records every command, keeps DNAT state. */
function harness(cfg = makeCfg()): Harness {
  const commands: Array<{ file: string; args: string[] }> = []
  const clock = { now: 1_000_000 }
  // What `iptables -t nat -S PREROUTING` would print.
  const kernel: string[] = []
  const fwd = new PortForward(cfg, {
    iptables: (args) => {
      commands.push({ file: 'iptables', args })
      const chain = args[1] === 'nat' ? args[3] : args[0]
      if (chain === 'PREROUTING' && (args.includes('-A') || args.includes('-I'))) {
        const dport = args[args.indexOf('--dport') + 1]
        const dest = args[args.indexOf('--to-destination') + 1]
        kernel.push(`-A PREROUTING -p tcp --dport ${dport} -j DNAT --to-destination ${dest}`)
      }
    },
    tryIptables: (args) => {
      commands.push({ file: 'iptables', args })
      const chain = args[1] === 'nat' ? args[3] : args[0]
      if (chain === 'PREROUTING' && args.includes('-D')) {
        const dport = args[args.indexOf('--dport') + 1]
        for (let i = kernel.length - 1; i >= 0; i--) {
          if (kernel[i].includes(`--dport ${dport} `)) kernel.splice(i, 1)
        }
      }
    },
    exec: (file, args) => {
      commands.push({ file, args })
      if (file === 'iptables') return kernel.join('\n')
      // `conntrack -D` exits 1 when nothing matched.
      const err: any = new Error('conntrack: 0 flow entries deleted')
      err.status = 1
      throw err
    },
    now: () => clock.now,
  })
  return { fwd, commands, clock, kernel }
}

beforeEach(() => {
  process.env.METAL_RUN_DIR = '/tmp'
})

describe('port quarantine', () => {
  test('a freed port is not handed to the next project inside the window', async () => {
    const h = harness()
    await h.fwd.ensure('proj-a', '172.16.1.2')
    const first = h.fwd.portOf('proj-a')!
    h.fwd.remove('proj-a')
    expect(h.fwd.isQuarantined(first)).toBe(true)

    await h.fwd.ensure('proj-b', '172.16.2.2')
    expect(h.fwd.portOf('proj-b')).not.toBe(first)
  })

  test('the port becomes allocatable again once the window expires', async () => {
    const h = harness()
    // Fill the range so the quarantine is the only thing keeping the port back.
    for (let i = 0; i < SPAN; i++) await h.fwd.ensure(`proj-${i}`, `172.16.0.${i + 1}`)
    h.fwd.remove('proj-3')
    const freed = [...Array(SPAN).keys()].find((i) => String(i) === '3')!
    const freedPort = BASE + freed

    h.clock.now += 121_000
    expect(h.fwd.isQuarantined(freedPort)).toBe(false)
    // Someone asking for it explicitly may now have it.
    await h.fwd.ensure('proj-new', '172.16.9.9')
    expect(h.fwd.portOf('proj-new')).toBeGreaterThanOrEqual(BASE)
  })

  test('allocation is round-robin, not lowest-first', async () => {
    const h = harness()
    await h.fwd.ensure('proj-a', '172.16.1.2')
    await h.fwd.ensure('proj-b', '172.16.1.3')
    const a = h.fwd.portOf('proj-a')!
    const b = h.fwd.portOf('proj-b')!
    expect(b).not.toBe(a)
    // Leave the low ports free (quarantined) and confirm the allocator keeps
    // walking instead of restarting at base.
    h.fwd.remove('proj-a')
    h.fwd.remove('proj-b')
    await h.fwd.ensure('proj-c', '172.16.1.4')
    // Both freed ports were the two lowest; the next allocation skipped them.
    expect(h.fwd.portOf('proj-c')).toBeGreaterThan(BASE + 1)
  })
})

describe('conntrack flush', () => {
  test('freeing a forward flushes conntrack for the port and the guest', async () => {
    const h = harness()
    await h.fwd.ensure('proj-a', '172.16.1.2')
    const port = h.fwd.portOf('proj-a')!
    h.commands.length = 0
    h.fwd.remove('proj-a')
    const conntrack = h.commands.filter((c) => c.file === 'conntrack').map((c) => c.args.join(' '))
    expect(conntrack).toContain(`-D -p tcp --orig-port-dst ${port}`)
    expect(conntrack).toContain('-D -p tcp -d 172.16.1.2')
  })

  test('a missing conntrack binary never blocks the teardown', async () => {
    const cfg = makeCfg()
    const fwd = new PortForward(cfg, {
      iptables: () => {},
      tryIptables: () => {},
      exec: (file) => {
        if (file === 'conntrack') {
          const err: any = new Error('spawn conntrack ENOENT')
          err.code = 'ENOENT'
          throw err
        }
        return ''
      },
      now: () => 1,
    })
    await fwd.ensure('proj-a', '172.16.1.2')
    expect(() => fwd.remove('proj-a')).not.toThrow()
    expect(fwd.portOf('proj-a')).toBeUndefined()
  })
})

describe('reconcile', () => {
  test('a forward for a VM that is no longer assigned is dropped', async () => {
    const h = harness()
    await h.fwd.ensure('proj-a', '172.16.1.2')
    const r = h.fwd.reconcile(new Map())
    expect(r.removed).toBe(1)
    expect(h.fwd.portOf('proj-a')).toBeUndefined()
  })

  test('an assigned VM with no forward gets one', async () => {
    const h = harness()
    const r = h.fwd.reconcile(new Map([['proj-a', '172.16.1.2']]))
    expect(r.installed).toBe(1)
    expect(h.fwd.portOf('proj-a')).toBeGreaterThanOrEqual(BASE)
    expect(h.kernel.some((l) => l.includes('172.16.1.2:8080'))).toBe(true)
  })

  test('a forward pointing at the wrong guest is re-pointed at the assigned one', async () => {
    const h = harness()
    await h.fwd.ensure('proj-a', '172.16.1.2')
    const r = h.fwd.reconcile(new Map([['proj-a', '172.16.9.9']]))
    expect(r.installed).toBe(1)
    expect(h.kernel.every((l) => !l.includes('172.16.1.2'))).toBe(true)
    expect(h.kernel.some((l) => l.includes('172.16.9.9:8080'))).toBe(true)
  })

  test('two projects sharing a port are split apart', async () => {
    const h = harness()
    await h.fwd.ensure('proj-a', '172.16.1.2')
    const port = h.fwd.portOf('proj-a')!
    // Force the collision the allocator would never produce by hand.
    ;(h.fwd as any).byProject.set('proj-b', { port, guestIp: '172.16.1.3' })
    const r = h.fwd.reconcile(
      new Map([
        ['proj-a', '172.16.1.2'],
        ['proj-b', '172.16.1.3'],
      ]),
    )
    expect(r.duplicated).toBe(1)
    expect(h.fwd.portOf('proj-a')).not.toBe(h.fwd.portOf('proj-b'))
  })

  test('a steady-state host needs no repair', async () => {
    const h = harness()
    await h.fwd.ensure('proj-a', '172.16.1.2')
    await h.fwd.ensure('proj-b', '172.16.1.3')
    const r = h.fwd.reconcile(
      new Map([
        ['proj-a', '172.16.1.2'],
        ['proj-b', '172.16.1.3'],
      ]),
    )
    expect(r).toEqual({ kept: 2, removed: 0, installed: 0, duplicated: 0, refused: 0 })
  })

  test('a re-point away from a guest that is still a running VM is refused (SHO-720)', async () => {
    const h = harness()
    await h.fwd.ensure('proj-a', '172.16.255.66')
    const r = h.fwd.reconcile(new Map([['proj-a', '172.16.0.38']]), {
      liveGuestIps: new Set(['172.16.255.66']),
    })
    // The old guest still runs — it is the VM holding the unsaved work — so its
    // traffic must not be moved to the second VM the assign booted.
    expect(r.refused).toBe(1)
    expect(r.installed).toBe(0)
    expect(h.kernel.some((l) => l.includes('172.16.255.66:8080'))).toBe(true)
    expect(h.kernel.every((l) => !l.includes('172.16.0.38'))).toBe(true)
  })
})
