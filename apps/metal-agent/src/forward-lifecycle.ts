// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * When is it safe to free a project's forwarded port?
 *
 * Only when the VM is gone. The agent's stop paths (idle reaper, `/suspend`,
 * `/stop`, `/destroy`, eviction, watchdog) each report an id they believe they
 * stopped, and the caller used to free that id's forward unconditionally. A
 * concurrent `/assign` or `/resume` for the same project can re-bind the VM
 * between the stop and the free, and then:
 *
 *   - the freshly installed forward is deleted for a VM that is running, so the
 *     project's public URL is dead, and
 *   - its port goes back to the allocator while the VM that used it is live.
 *
 * That is the state found on the host in the 2026-12-11 incident (a project
 * reported idle-suspended, still assigned and running, no port-forward entry).
 * So every stop path consults the pool AFTER the operation and settles the
 * forward from what is actually true: assigned → keep (and re-install if the
 * forward is missing), gone → free.
 */

export interface ForwardSettlement {
  /** Install/refresh the forward for a still-running VM. */
  ensure(projectId: string, guestIp: string): Promise<string>
  /** Free the project's forward (quarantines the port). */
  remove(projectId: string): void
}

export interface AssignedLookup {
  getAssigned(projectId: string): { handle: { guestIp: string } } | undefined
}

export interface SettleReport {
  /** The VM was still assigned: its forward was kept (or re-installed). */
  kept: boolean
}

/**
 * Settle ONE project's forward after a stop-path operation. Never frees a
 * forward while the pool still lists the VM as assigned.
 */
export async function settleForward(
  fwd: ForwardSettlement,
  pool: AssignedLookup,
  projectId: string,
  log: (message: string) => void = (m) => console.warn(m),
): Promise<SettleReport> {
  const assigned = pool.getAssigned(projectId)
  if (assigned) {
    // Re-assigned while we were stopping it (a resume won the race). Its forward
    // is the one the resume installed — and if that failed, this puts it back.
    try {
      await fwd.ensure(projectId, assigned.handle.guestIp)
    } catch (err: any) {
      log(`[fwd] could not keep the forward for still-assigned ${projectId}: ${err?.message ?? err}`)
    }
    return { kept: true }
  }
  fwd.remove(projectId)
  return { kept: false }
}

/** `settleForward` over a batch, sequentially (each call is cheap and ordered). */
export async function settleForwards(
  fwd: ForwardSettlement,
  pool: AssignedLookup,
  projectIds: Iterable<string>,
  log?: (message: string) => void,
): Promise<string[]> {
  const kept: string[] = []
  for (const id of projectIds) {
    const r = await settleForward(fwd, pool, id, log)
    if (r.kept) kept.push(id)
  }
  return kept
}
