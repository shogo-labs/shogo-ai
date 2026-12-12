// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Refuse placement calls until the agent has re-adopted the VMs that survived
 * its restart.
 *
 * `server.ts` starts serving before `pool.start()` has finished `adopt()`, so
 * for the first seconds of every deploy the pool does not know about the
 * microVMs that are still running. A placement call served in that window is
 * not merely inaccurate — `/assign` found nothing assigned for the key, found
 * its snapshot in durable storage and COLD-BOOTED A SECOND VM for it. `adopt()`
 * then finished and adopted the first VM, and the port forward was re-pointed
 * at the new one: the VM holding 33 minutes of never-saved work was orphaned
 * and its work lost (Nada App on the v2.7.6 release, SHO-720).
 *
 * So a state-changing control call gets `503` + `x-metal-restarting` — the exact
 * response the drain already sends on SIGTERM, which the control plane knows to
 * retry into the same host (see `metal-warm-pool-controller.agentFetch`) —
 * until adoption is complete. Reads, liveness, `/touch` and the hydrate streams
 * stay served: none of them can start, stop or replace a VM, and an agent that
 * cannot answer them looks dead.
 */

/** Calls that can start, stop, replace or re-point a VM. */
const GATED_PATHS = new Set([
  '/assign',
  '/resume',
  '/suspend',
  '/stop',
  '/recycle',
  '/destroy',
  '/gc',
  '/backup-source',
  '/resize',
  '/drain-foreign-members',
  '/admin/rollback-rootfs',
  '/admin/probe-rootfs',
])

/** Member mount (`POST /runtimes/<key>/members`) and unmount (DELETE …/members/<id>). */
function isMemberCall(path: string): boolean {
  return path.startsWith('/runtimes/') && path.includes('/members')
}

export class StartupGate {
  private logged = new Set<string>()

  /** `adopted` answers "has adopt() finished?" — the pool owns that fact. */
  constructor(private readonly adopted: () => boolean) {}

  /**
   * True when this request must be answered `503 x-metal-restarting` instead of
   * being served, because the pool has not re-adopted the host's live VMs yet.
   */
  refuses(path: string, method: string): boolean {
    if (this.adopted()) return false
    // A read cannot start a VM, and the control plane's own liveness/hydrate
    // traffic has to keep working through the window or a restarting host looks
    // dead and gets failed over.
    if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return false
    const gated = GATED_PATHS.has(path) || isMemberCall(path)
    if (gated && !this.logged.has(path)) {
      this.logged.add(path)
      console.warn(
        `[metal-agent] refusing ${method} ${path} while adopting this host's live VMs — 503 x-metal-restarting (SHO-720)`,
      )
    }
    return gated
  }
}
