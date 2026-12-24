// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Public per-VM port-forwarding — the pre-mesh data path.
 *
 * The control plane resolves a project to `http://{meshIp}:{agentPort}/assign`,
 * which returns a runtime URL it then connects to directly. In a real mesh that
 * URL is the private TAP guest IP (172.16.x.x). But when the control plane can
 * only reach this host over the public internet (e.g. OKE VCN-native pods that
 * have internet egress but no route to the TAP subnet), we instead DNAT a host
 * public port to the guest's :guestPort and hand back http://{publicHost}:{port}.
 *
 * Rules per forward (all removed on teardown):
 *   nat  PREROUTING  [-s allow] -p tcp --dport PORT -j DNAT --to guestIp:guestPort
 *   nat  POSTROUTING -p tcp -d guestIp --dport guestPort -j MASQUERADE
 *   filter FORWARD (insert) [-s allow] -p tcp -d guestIp --dport guestPort ACCEPT
 *
 * The FORWARD rule is inserted at the top so it wins over Docker's default-DROP
 * FORWARD policy. Locked to `fwdAllowCidr` (the control-plane egress IP) so the
 * forwarded ports are not open to the public internet.
 *
 * A forward's lifetime is a property of the VM's, not of a request (SHO-699):
 *
 *   - A freed port is QUARANTINED (`fwdPortQuarantineMs`) before it can be
 *     handed to another project. Freeing a port does not expire the conntrack
 *     entries that already picked that port for an established flow, nor the
 *     API's cached URL for the project that used to own it, so an immediate
 *     reallocation keeps delivering the previous tenant's traffic to the new
 *     one. `conntrack -D` on remove is the second half of the same fix.
 *   - Ports are allocated round-robin over the range rather than lowest-first,
 *     so a freed port is not automatically the next one handed out.
 *   - `reconcile()` is the invariant check: one forward per assigned VM, no two
 *     forwards on one port, no forward pointing at a guest that is not assigned.
 */

import { execFileSync } from 'child_process'
import { readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

import { config } from './config'
import { M, metrics } from './metrics'

interface Forward {
  port: number
  guestIp: string
}

/** Injectable side effects — the real ones by default, fakes in tests. */
export interface PortForwardDeps {
  /** Run iptables, throwing on failure. */
  iptables?: (args: string[]) => void
  /** Run iptables without caring about the exit status (idempotent deletes). */
  tryIptables?: (args: string[]) => void
  /** Run a command and return stdout. */
  exec?: (file: string, args: string[]) => string
  /** Milliseconds since the epoch. */
  now?: () => number
  /** Resolve the persisted state file (defaults to `<runDir>/port-forward.json`). */
  stateFile?: string
}

function defaultIptables(args: string[]): void {
  execFileSync('iptables', args, { stdio: 'pipe' })
}

export class PortForward {
  private byProject = new Map<string, Forward>()
  private used = new Set<number>()
  /** port → earliest time it may be handed out again (SHO-699). */
  private quarantined = new Map<number, number>()
  /** Round-robin cursor over the range, so freed ports are not handed out next. */
  private cursor = 0
  readonly enabled: boolean
  private readonly base: number
  private readonly span: number
  private readonly guestPort: number
  private readonly publicHost: string
  private readonly quarantineMs: number
  /** Pre-split allow CIDRs → one rule-set per source (empty = a single any-source ruleset). */
  private readonly sources: (string | null)[]
  /**
   * projectId→port/guestIp map persisted to disk. The kernel keeps the DNAT
   * rules across a node-agent restart, but this in-memory map (which port serves
   * which project) is lost — so on restart we could hand a live project a NEW
   * port (breaking the URL the control plane holds) or fail to clean its rules
   * on suspend. Persisting + reloading keeps forwards stable so adopted VMs keep
   * their exact public URL.
   */
  private readonly stateFile: string
  private readonly iptables: (args: string[]) => void
  private readonly tryIptables: (args: string[]) => void
  private readonly exec: (file: string, args: string[]) => string
  private readonly now: () => number

  constructor(cfg = config, deps: PortForwardDeps = {}) {
    this.publicHost = cfg.publicHost
    this.enabled = !!cfg.publicHost
    this.base = cfg.fwdPortBase
    this.span = cfg.fwdPortSpan
    this.guestPort = cfg.guestPort
    this.quarantineMs = Math.max(0, cfg.fwdPortQuarantineMs ?? 0)
    const cidrs = cfg.fwdAllowCidr
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    this.sources = cidrs.length ? cidrs : [null]
    this.stateFile = deps.stateFile ?? join(cfg.runDir, 'port-forward.json')
    this.iptables = deps.iptables ?? defaultIptables
    this.tryIptables =
      deps.tryIptables ??
      ((args) => {
        try {
          this.iptables(args)
        } catch {
          /* idempotent best-effort */
        }
      })
    this.exec = deps.exec ?? ((file, args) => execFileSync(file, args, { encoding: 'utf8' }))
    this.now = deps.now ?? Date.now
    if (this.enabled) this.load()
  }

  private load(): void {
    try {
      const entries = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Array<{
        projectId: string
        port: number
        guestIp: string
      }>
      for (const e of entries) {
        if (!e || typeof e.port !== 'number' || !e.guestIp || !e.projectId) continue
        this.byProject.set(e.projectId, { port: e.port, guestIp: e.guestIp })
        this.used.add(e.port)
      }
    } catch {
      /* no prior state (fresh host / first boot) */
    }
  }

  private save(): void {
    try {
      const entries = [...this.byProject.entries()].map(([projectId, f]) => ({
        projectId,
        port: f.port,
        guestIp: f.guestIp,
      }))
      writeFileSync(this.stateFile, JSON.stringify(entries))
    } catch {
      /* best-effort persistence */
    }
  }

  /** Ports still inside their quarantine window, or `[]` when it is disabled. */
  private quarantinedPorts(now = this.now()): Set<number> {
    const held = new Set<number>()
    for (const [port, until] of this.quarantined) {
      if (until > now) held.add(port)
      else this.quarantined.delete(port)
    }
    return held
  }

  private alloc(preferred?: number): number {
    const held = this.enabled ? this.quarantinedPorts() : new Set<number>()
    if (preferred !== undefined && !this.used.has(preferred) && !held.has(preferred)) {
      this.used.add(preferred)
      this.quarantined.delete(preferred)
      return preferred
    }
    // Round-robin over the range instead of lowest-first: after a free, the
    // lowest port is exactly the one whose conntrack entries and cached URLs
    // are still warm, so it is the last one we want to hand out next.
    for (let i = 0; i < this.span; i++) {
      const p = this.base + ((this.cursor + i) % this.span)
      if (this.used.has(p) || held.has(p)) continue
      this.cursor = (p - this.base + 1) % this.span
      this.used.add(p)
      return p
    }
    // Every port is either in use or quarantined. Waiting is not an option (the
    // caller is an assign), so take the oldest quarantined port rather than
    // failing the host: conntrack was flushed on free, and the API's URL cache
    // is far shorter than the quarantine, so this is the least-bad choice.
    let oldest: number | undefined
    let oldestUntil = Infinity
    for (const [port, until] of this.quarantined) {
      if (this.used.has(port)) continue
      if (until < oldestUntil) {
        oldest = port
        oldestUntil = until
      }
    }
    if (oldest !== undefined) {
      this.quarantined.delete(oldest)
      this.used.add(oldest)
      console.warn(`[fwd] range exhausted — reusing quarantined port ${oldest} before its window ended`)
      return oldest
    }
    throw new Error(`no free forward port in [${this.base},${this.base + this.span})`)
  }

  private ruleArgs(port: number, guestIp: string, src: string | null) {
    const dest = `${guestIp}:${this.guestPort}`
    const s = src ? ['-s', src] : []
    return {
      pre: ['-t', 'nat', 'PREROUTING', ...s, '-p', 'tcp', '--dport', String(port), '-j', 'DNAT', '--to-destination', dest],
      post: ['-t', 'nat', 'POSTROUTING', '-p', 'tcp', '-d', guestIp, '--dport', String(this.guestPort), '-j', 'MASQUERADE'],
      fwd: ['FORWARD', ...s, '-p', 'tcp', '-d', guestIp, '--dport', String(this.guestPort), '-j', 'ACCEPT'],
    }
  }

  /** Install DNAT for a project's guest; returns the public URL to hand back. */
  async ensure(projectId: string, guestIp: string): Promise<string> {
    if (!this.enabled) return `http://${guestIp}:${this.guestPort}`
    const cur = this.byProject.get(projectId)
    if (cur && cur.guestIp === guestIp) return this.urlFor(cur.port)

    const port = cur ? cur.port : this.alloc()
    if (cur && cur.guestIp !== guestIp) this.removeRules(cur.port, cur.guestIp)

    this.installRules(port, guestIp)
    this.byProject.set(projectId, { port, guestIp })
    this.save()
    return this.urlFor(port)
  }

  /** Install (idempotently) the DNAT/MASQUERADE/FORWARD rules for a forward. */
  private installRules(port: number, guestIp: string): void {
    // Converge: drop any PREROUTING DNAT for this port pointing at a DIFFERENT
    // guest. Such shadows arise when a prior instance was SIGKILLed (no cleanup)
    // or a guest IP changed without teardown; because iptables is first-match,
    // a stale rule ordered ahead of ours would silently misroute the port to a
    // dead guest — exactly the failure that undermines adopt-on-restart.
    this.purgeStalePre(port, guestIp)
    for (const src of this.sources) {
      const r = this.ruleArgs(port, guestIp, src)
      this.tryIptables(['-t', 'nat', '-D', 'PREROUTING', ...this.tail(r.pre)])
      this.iptables(['-t', 'nat', '-A', 'PREROUTING', ...this.tail(r.pre)])
      this.tryIptables(['-t', 'nat', '-D', 'POSTROUTING', ...this.tail(r.post)])
      this.iptables(['-t', 'nat', '-A', 'POSTROUTING', ...this.tail(r.post)])
      this.tryIptables(['-D', ...r.fwd])
      this.iptables(['-I', ...r.fwd])
    }
  }

  /** Delete every PREROUTING DNAT for `port` whose destination is not guestIp. */
  private purgeStalePre(port: number, guestIp: string): void {
    let out = ''
    try {
      out = this.exec('iptables', ['-t', 'nat', '-S', 'PREROUTING'])
    } catch {
      return
    }
    const want = `--to-destination ${guestIp}:${this.guestPort}`
    for (const line of out.split('\n')) {
      if (!line.startsWith('-A PREROUTING ')) continue
      if (!new RegExp(`--dport ${port}(\\s|$)`).test(line)) continue
      if (!line.includes('-j DNAT')) continue
      if (line.includes(want)) continue // the mapping we intend to keep
      // Rewrite `-A PREROUTING …` → a `-D` delete for the exact rule.
      const args = line.replace(/^-A /, '-D ').trim().split(/\s+/)
      this.tryIptables(['-t', 'nat', ...args])
    }
  }

  /**
   * Reconcile forwards after an adopt-on-restart. `keep` is the set of
   * projectIds whose VMs were re-adopted: their DNAT rules persisted in the
   * kernel and their port mapping was reloaded from disk, so we re-assert the
   * rules (idempotent; also survives an iptables flush). Forwards for any other
   * project — its VM was not adopted — are torn down. Returns the kept count.
   */
  retainAndReassert(keep: Set<string>): number {
    if (!this.enabled) return 0
    for (const projectId of [...this.byProject.keys()]) {
      if (!keep.has(projectId)) {
        this.remove(projectId)
        continue
      }
      const f = this.byProject.get(projectId)!
      try {
        this.installRules(f.port, f.guestIp)
      } catch (err: any) {
        console.error(`[fwd] reassert failed for ${projectId}:`, err?.message ?? err)
      }
    }
    // Sweep the whole managed port range: delete any DNAT the kernel still holds
    // from a prior instance (SIGKILL / crash left no cleanup) that no live
    // forward accounts for. Without this, a stale rule ordered ahead of the
    // correct one first-matches and misroutes the port to a dead guest.
    this.reconcileKernel()
    this.save()
    return this.byProject.size
  }

  /**
   * Delete every PREROUTING DNAT in our managed port range [base, base+span)
   * whose port→destination does not correspond to a current live forward. Scoped
   * strictly to our range so it can never touch unrelated host rules.
   */
  private reconcileKernel(): void {
    let out = ''
    try {
      out = this.exec('iptables', ['-t', 'nat', '-S', 'PREROUTING'])
    } catch {
      return
    }
    const desired = new Set<string>()
    for (const f of this.byProject.values()) desired.add(`${f.port}:${f.guestIp}`)
    let purged = 0
    for (const line of out.split('\n')) {
      if (!line.startsWith('-A PREROUTING ') || !line.includes('-j DNAT')) continue
      const portM = line.match(/--dport (\d+)\b/)
      const destM = line.match(/--to-destination ([\d.]+):\d+/)
      if (!portM || !destM) continue
      const port = parseInt(portM[1], 10)
      if (port < this.base || port >= this.base + this.span) continue // not ours
      if (desired.has(`${port}:${destM[1]}`)) continue
      const args = line.replace(/^-A /, '-D ').trim().split(/\s+/)
      this.tryIptables(['-t', 'nat', ...args])
      purged++
    }
    if (purged) console.log(`[fwd] reconcile: purged ${purged} stale DNAT rule(s) in [${this.base},${this.base + this.span})`)
  }

  /**
   * The steady-state invariant (SHO-699), run from the agent's reaper tick:
   * every assigned VM has exactly one forward, no two forwards share a port, no
   * forward points at a guest that is not assigned. Repairs what it can and logs
   * what it did; the numbers are the alert signal (a host that keeps repairing
   * is a host whose lifecycle is racing).
   */
  reconcile(
    assigned: Map<string, string>,
    opts: { liveGuestIps?: Set<string> } = {},
  ): { kept: number; removed: number; installed: number; duplicated: number; refused: number } {
    if (!this.enabled) return { kept: 0, removed: 0, installed: 0, duplicated: 0, refused: 0 }
    let removed = 0
    let installed = 0
    let duplicated = 0
    let kept = 0
    let refused = 0
    const liveGuestIps = opts.liveGuestIps

    // A forward whose VM is gone is stale: forget it (and quarantine the port).
    for (const [projectId, f] of [...this.byProject.entries()]) {
      if (assigned.has(projectId)) continue
      console.warn(`[fwd] reconcile: dropping forward for ${projectId} (port ${f.port}) — VM not assigned`)
      this.remove(projectId)
      removed++
    }

    // Two projects on one port is the misroute precondition. Keep the one whose
    // guest the port actually points at; re-allocate anybody else.
    const byPort = new Map<number, string[]>()
    for (const [projectId, f] of this.byProject.entries()) {
      byPort.set(f.port, [...(byPort.get(f.port) ?? []), projectId])
    }
    for (const [port, ids] of byPort) {
      if (ids.length < 2) continue
      duplicated += ids.length - 1
      console.error(`[fwd] reconcile: ${ids.length} forwards share port ${port} (${ids.join(', ')}) — re-allocating all but the first`)
      const keepId = ids[0]
      for (const projectId of ids.slice(1)) {
        const f = this.byProject.get(projectId)!
        this.byProject.delete(projectId)
        this.used.delete(port)
        const fresh = this.alloc()
        try {
          this.installRules(fresh, f.guestIp)
          this.byProject.set(projectId, { port: fresh, guestIp: f.guestIp })
          console.warn(`[fwd] reconcile: ${projectId} moved to port ${fresh}`)
        } catch (err: any) {
          console.error(`[fwd] reconcile: could not re-forward ${projectId}:`, err?.message ?? err)
        }
      }
      if (this.byProject.has(keepId)) kept++
    }

    // Every assigned VM must have a forward, on its OWN guest.
    for (const [projectId, guestIp] of assigned) {
      const f = this.byProject.get(projectId)
      if (!f) {
        try {
          const port = this.alloc()
          this.installRules(port, guestIp)
          this.byProject.set(projectId, { port, guestIp })
          installed++
          console.warn(`[fwd] reconcile: installed missing forward for ${projectId} on port ${port}`)
        } catch (err: any) {
          console.error(`[fwd] reconcile: could not forward ${projectId}:`, err?.message ?? err)
        }
        continue
      }
      if (f.guestIp !== guestIp) {
        // Never move a key's traffic off a guest that is still a RUNNING VM.
        //
        // A second live VM for one key means something upstream started a VM it
        // should not have (an /assign that beat adoption). Re-pointing at the
        // newer one strands the first — which is the VM that holds the unsaved
        // work, and how Nada App lost 33 minutes (SHO-720). Keep serving the VM
        // the port already points at and make the duplicate loud; the pool's
        // own guard stops the duplicate from being created in the first place.
        if (liveGuestIps?.has(f.guestIp)) {
          refused++
          metrics.inc(M.fwdRepointRefused)
          console.error(
            `[fwd] reconcile: REFUSING to re-point ${projectId} from ${f.guestIp} to ${guestIp} — ` +
              `${f.guestIp} is still a RUNNING VM, so the key has two live VMs (SHO-720)`,
          )
          continue
        }
        console.warn(`[fwd] reconcile: ${projectId} forward points at ${f.guestIp}, VM is ${guestIp} — re-pointing`)
        try {
          this.removeRules(f.port, f.guestIp)
          this.installRules(f.port, guestIp)
          this.byProject.set(projectId, { port: f.port, guestIp })
          installed++
        } catch (err: any) {
          console.error(`[fwd] reconcile: could not re-point ${projectId}:`, err?.message ?? err)
        }
        continue
      }
      kept++
    }

    if (removed || installed || duplicated || refused) {
      console.warn(
        `[fwd] reconcile: kept=${kept} removed=${removed} installed=${installed} duplicated=${duplicated}` +
          `${refused ? ` refused_repoint=${refused}` : ''}`,
      )
      this.save()
    }
    return { kept, removed, installed, duplicated, refused }
  }

  /** Strip a leading ['-t','nat','CHAIN'] / ['CHAIN'] marker to reusable rule args. */
  private tail(rule: string[]): string[] {
    if (rule[0] === '-t') return rule.slice(3) // drop -t nat CHAIN
    return rule.slice(1) // drop CHAIN
  }

  private removeRules(port: number, guestIp: string): void {
    for (const src of this.sources) {
      const r = this.ruleArgs(port, guestIp, src)
      this.tryIptables(['-t', 'nat', '-D', 'PREROUTING', ...this.tail(r.pre)])
      this.tryIptables(['-t', 'nat', '-D', 'POSTROUTING', ...this.tail(r.post)])
      this.tryIptables(['-D', ...r.fwd])
    }
  }

  /**
   * Drop the established flows that still believe they reach the guest through
   * this port. Without it a keep-alive socket opened before the free keeps
   * delivering to the old destination long after the DNAT rule is gone — the
   * ~50% alternation in the 2026-12-11 incident. Best-effort: conntrack is not
   * installed everywhere, and a failed flush must never block a teardown.
   */
  private flushConntrack(port: number, guestIp: string): void {
    const attempts: string[][] = [
      ['-D', '-p', 'tcp', '--orig-port-dst', String(port)],
      ['-D', '-p', 'tcp', '-d', guestIp],
    ]
    for (const args of attempts) {
      try {
        this.exec('conntrack', args)
      } catch (err: any) {
        // `conntrack` missing, or no entry matched (exit 1) — both are fine.
        const code = err?.status ?? err?.code
        if (code !== 1 && code !== 'ENOENT') {
          console.warn(`[fwd] conntrack flush ${args.join(' ')} failed:`, err?.message ?? err)
        }
      }
    }
    try {
      console.log(`[fwd] flushed conntrack for port ${port} → ${guestIp}`)
    } catch {
      /* logging must never throw */
    }
  }

  remove(projectId: string): void {
    const cur = this.byProject.get(projectId)
    if (!cur) return
    this.removeRules(cur.port, cur.guestIp)
    this.flushConntrack(cur.port, cur.guestIp)
    this.used.delete(cur.port)
    if (this.quarantineMs > 0) this.quarantined.set(cur.port, this.now() + this.quarantineMs)
    this.byProject.delete(projectId)
    this.save()
  }

  removeAll(): void {
    for (const id of [...this.byProject.keys()]) this.remove(id)
  }

  /** Which port a project currently holds (tests + diagnostics). */
  portOf(projectId: string): number | undefined {
    return this.byProject.get(projectId)?.port
  }

  /** Is this port being held out of the allocator right now? (tests + diagnostics) */
  isQuarantined(port: number): boolean {
    return this.quarantinedPorts().has(port)
  }

  private urlFor(port: number): string {
    return `http://${this.publicHost}:${port}`
  }
}
