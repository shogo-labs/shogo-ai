// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Persistent registry of LIVE (assigned, running) microVMs.
 *
 * The `assigned` map — projectId → the firecracker process currently serving it
 * — lives in memory. A node-agent restart (every code deploy) loses it. Today
 * that is masked by systemd killing the whole cgroup on restart, which takes the
 * firecracker children down with the agent; the projects then cold-resume from
 * their last snapshot on the next open.
 *
 * For a ROLLING deploy we instead keep the firecracker processes running across
 * the restart (systemd `KillMode=process`) and RE-ADOPT them in the new agent.
 * This is the same pattern containerd's runtime-v2 shims use: each shim persists
 * its connection info (bootstrap.json / shim.pid / shim.sock) and on a containerd
 * restart the daemon reconnects to the still-running shim instead of recreating
 * the workload. This file is our `bootstrap.json`: enough per-VM state that a
 * fresh process can re-attach to a running firecracker (its API unix socket) and
 * its guest (the /30 TAP IP) WITHOUT rebooting the VM.
 *
 * Writes are atomic per-entry (tmp + rename) so a crash mid-write never yields a
 * torn record, mirroring CacheIndex. Entries are removed as soon as a VM leaves
 * the assigned set (suspend / stop / evict) so the registry only ever describes
 * VMs that should be running right now.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { VmNet } from './net'
import type { RecycleAbortClass } from './recycle-classify'

/**
 * Writable-state lineage for one member of a merged-root workspace runtime —
 * the per-member counterpart of AssignedVm.dataParentEtag / dataUntrustedReason
 * plus the cadence bookkeeping used by the periodic exporter.
 */
export interface MemberDataState {
  parentEtag?: string
  untrustedReason?: string
  lastUploadAt?: number
  lastBytes?: number
  lastDailyCopyDate?: string
  /**
   * Source lineage for the member's `{memberId}/project-src.tar.gz`: the ETag
   * of the backup its subfolder was hydrated from (or last wrote).
   */
  sourceParentEtag?: string
  /**
   * This VM hydrated the member's source itself, so a missing
   * `sourceParentEtag` means no backup existed (create-only) rather than
   * lineage from before it was tracked (adopt, the migration tail).
   */
  sourceLinked?: boolean
  /** Sticky: the member's tree cannot be vouched for, so its source export is quarantined. */
  sourceUntrustedReason?: string
}

export interface LiveVmEntry {
  projectId: string
  /** firecracker --id (the handle id). */
  vmId: string
  /** firecracker process pid — the liveness + adoption key. */
  pid: number
  guestIp: string
  /** http://<guestIp>:<guestPort> — the in-guest agent. */
  agentUrl: string
  /** firecracker API unix socket (persists in runDir across a restart). */
  socketPath: string
  serialLog: string
  net: VmNet
  rootfs: string
  vcpus: number
  memoryMB: number
  /** VM class this handle was booted as (Phase 1 docker project class). Absent = 'standard'. */
  vmClass?: 'standard' | 'docker'
  /** Second data-drive backing path (docker class), if any. */
  dataDrive?: string
  /** Workspace drive backing path (see data-drive.ts). */
  workspaceDrive?: string
  /** Read-only stack-cache drive this VM booted with (SHO-650), if any. */
  stackCache?: string
  assignedAt: number
  lastTouchedAt: number
  /** Snapshot files this VM was restored from (protected from orphan reclaim). */
  restoredFrom?: { vmstate: string; mem: string }
  /** Golden-rootfs identity the guest booted from. See AssignedVm.bootRootfsIdentity. */
  bootRootfsIdentity?: string
  /** Always-on (paid tier): reaper never idle-suspends; persisted for adopt. */
  alwaysOn?: boolean
  /** Guest RUNTIME_AUTH_SECRET — lets suspend call the guest `/pool/export`. */
  runtimeToken?: string
  /** Server-backed published subdomain — drives host-side writable-state export. */
  publishedSubdomain?: string
  /**
   * Workspace lineage, persisted so adopt-on-restart keeps the write-side
   * anti-clobber guard armed: whether this VM's source came from the template,
   * a durable backup, or a snapshot, and the ETag of the backup it descends
   * from. See AssignedVm.workspaceOrigin / backupParentEtag.
   */
  workspaceOrigin?: 'template' | 'backup' | 'snapshot'
  backupParentEtag?: string
  /**
   * ETag of the durable writable-state archive this VM's database descends
   * from. Persisted for the same reason as `backupParentEtag`: after an agent
   * restart, an adopted VM must keep the lineage that authorizes it to
   * overwrite its data archive. See AssignedVm.dataParentEtag.
   */
  dataParentEtag?: string
  /**
   * Why this VM may not write its writable state at all. Persisted so an agent
   * restart cannot launder a known-bad database into a trusted one — dropping
   * it on adopt would turn an untrusted VM into a create-only one, which is
   * allowed to seed an archive. See AssignedVm.dataUntrustedReason.
   */
  dataUntrustedReason?: string
  /** Encrypted home-directory archive lineage. See AssignedVm.homeParentEtag. */
  homeParentEtag?: string
  /** Sticky: home hydrate failed, so exports must not overwrite it. See AssignedVm.homeUntrustedReason. */
  homeUntrustedReason?: string
  /** Per-member writable-state lineage for workspace runtimes. See AssignedVm.memberData. */
  memberData?: Record<string, MemberDataState>
  /**
   * The guest cannot snapshot this VM's database (SHO-541). Persisted so the
   * age of the failure survives an agent restart — adopt-on-restart would
   * otherwise reset the alert's clock every deploy.
   */
  dataSnapshotFailure?: { code: string; message: string; since: number; attempts: number }
  /**
   * Every writable-state export failure, not only the named snapshot code
   * (SHO-710). Persisted for the same reason as `dataSnapshotFailure`: the
   * uncovered-seconds alert must not reset on every deploy.
   */
  dataBackupFailure?: {
    reason: string
    message: string
    since: number
    attempts: number
    lastCoveredAt?: number
    lastHostCaptureAt?: number
    lossyKeys?: string[]
  }
  /** Last time this VM's durable writable-state archive was known current. */
  dataLastCoveredAt?: number
  /** Last successful host-side data capture from this VM's disks. */
  dataHostCaptureAt?: number
  /** Backoff for further host captures of this VM. */
  dataHostCaptureRetryAt?: number
  /** Last time this VM's durable HOME archive was known current. */
  homeLastCoveredAt?: number
  /**
   * Per-kind uncovered bookkeeping (SHO-710). Survives a restart for the same
   * reason `dataBackupFailure` does: a redeploy must not restart the clock on a
   * backup that has been missing for three days.
   */
  backupUncovered?: Record<string, { firstSeenAt: number; lastTickAt?: number }>
  /** Last recycle refused because the durable archive was stale or absent. */
  staleDataRefused?: { since: number; archiveAt: number | null; etag: string | null }
  /** Mounted member ids for a workspace runtime. See AssignedVm.workspaceMemberIds. */
  workspaceMemberIds?: string[]
  /**
   * ETag of the durable `.git` archive this VM's repo descends from. Same
   * adopt-on-restart role as `dataParentEtag`.
   */
  repoParentEtag?: string
  /** Sticky: repo hydrate failed. Must survive adopt so we never launder it. */
  repoUntrustedReason?: string
  /** Sticky: source tree cannot be vouched for. See AssignedVm.sourceUntrustedReason. */
  sourceUntrustedReason?: string
  /** See AssignedVm.lastBackupAt — survives a restart so staleness is not reset by a deploy. */
  lastBackupAt?: number
  /** See AssignedVm.holdsUndurableWork — a resumed VM keeps its mark across a restart. */
  holdsUndurableWork?: { step: string; reason: string; since: number }
  /** See AssignedVm.stateSince. */
  stateSince?: number
  /** See AssignedVm.repoLinked. */
  repoLinked?: boolean
  /** See AssignedVm.publishedDataLoaded. */
  publishedDataLoaded?: boolean
  /** See AssignedVm.quarantine — survives a restart so the cap cannot reset. */
  quarantine?: LedgerQuarantineState
  /** See AssignedVm.openState: `'opening'` means the assign was cut off (SHO-584). */
  openState?: 'opening' | 'ready'
  /**
   * See AssignedVm.userSeenSinceAssign — persisted so an adopt can tell whether
   * a mid-open VM holds work that exists nowhere else (SHO-584).
   */
  userSeenSinceAssign?: boolean
  /** See AssignedVm.repoCorruptFailure. */
  repoCorruptFailure?: { code: string; message: string; since: number; attempts: number; retryAt: number }
  /** See AssignedVm.rotateRetryAt / rotationBlocked (SHO-584). */
  rotateRetryAt?: number
  rotationBlocked?: { reason: string; since: number }
  /** See AssignedVm.rotationFailure — the same-reason streak behind a block. */
  rotationFailure?: { step: string; class: RecycleAbortClass; detail: string; since: number; attempts: number }
  /** See AssignedVm.refuseCount / refusedSince / refuseRetryAt / refusalLogged. */
  refuseCount?: number
  refusedSince?: number
  refuseRetryAt?: number
  refusalLogged?: boolean
  v: 1
}

/**
 * The `conflict/` bookkeeping shape (see quarantine.ts). Redeclared structurally
 * so this registry file stays free of the S3/quarantine module's dependencies.
 */
export interface LedgerQuarantineState {
  last?: Partial<
    Record<'source' | 'data' | 'home' | 'repo', { size: number; sha256: string; key: string }>
  >
  day?: string
  writes?: number
}

export class LiveRegistry {
  private dir: string

  constructor(runDir: string) {
    this.dir = join(runDir, 'live')
    mkdirSync(this.dir, { recursive: true })
  }

  private path(projectId: string): string {
    return join(this.dir, `${encodeURIComponent(projectId)}.json`)
  }

  put(entry: LiveVmEntry): void {
    const p = this.path(entry.projectId)
    const tmp = `${p}.tmp`
    writeFileSync(tmp, JSON.stringify(entry))
    try {
      renameSync(tmp, p) // atomic on the same filesystem
    } catch {
      writeFileSync(p, JSON.stringify(entry))
      rmSync(tmp, { force: true })
    }
  }

  get(projectId: string): LiveVmEntry | null {
    const p = this.path(projectId)
    if (!existsSync(p)) return null
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as LiveVmEntry
    } catch {
      return null
    }
  }

  remove(projectId: string): void {
    rmSync(this.path(projectId), { force: true })
  }

  /** All valid entries; silently skips corrupt files. */
  all(): LiveVmEntry[] {
    const out: LiveVmEntry[] = []
    let names: string[] = []
    try {
      names = readdirSync(this.dir)
    } catch {
      return out
    }
    for (const name of names) {
      if (!name.endsWith('.json') || name.endsWith('.tmp')) continue
      try {
        const e = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as LiveVmEntry
        if (e && e.projectId && typeof e.pid === 'number') out.push(e)
      } catch {
        /* skip corrupt */
      }
    }
    return out
  }
}

/** True if a process with this pid currently exists (signal 0 probe). */
export function pidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err: any) {
    // ESRCH = no such process; EPERM = exists but not signalable (still alive).
    return err?.code === 'EPERM'
  }
}
