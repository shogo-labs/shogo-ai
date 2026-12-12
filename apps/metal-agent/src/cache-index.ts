// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Persistent local cache index.
 *
 * The `suspended` map that tracks which projects have a hot snapshot on this
 * host lives in memory. Without persistence, a node-agent restart (every deploy)
 * loses it — and the orphan reaper would then delete thousands of perfectly good
 * snapshots on NVMe, forcing every project through a durable-store pull. That is
 * a self-inflicted stampede on every deploy.
 *
 * So on every suspend we write a small JSON index entry beside the hot files;
 * at startup we rehydrate the `suspended` map from these entries (dropping any
 * whose artifacts are missing). The index is also the authority the orphan
 * reaper checks before deleting a file, and it carries `lastAccessAt` so LRU
 * survives restarts too.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import type { VmNet } from './net'

export interface CacheEntry {
  projectId: string
  vmId: string
  snapshotPath: string
  memFilePath: string
  rootfs: string
  net: VmNet
  vcpus: number
  memoryMB: number
  bytesMem: number
  bytesState: number
  /** Actual allocated NVMe bytes of the rootfs (CoW-aware), measured at suspend. */
  bytesRootfs: number
  createdAt: number
  suspendedAt: number
  lastAccessAt: number
  rootfsIdentity: string
  /**
   * VM class this snapshot was taken from (Phase 1 docker project class).
   * Absent = 'standard'. See the matching field on SnapshotMeta.
   */
  vmClass?: 'standard' | 'docker'
  /** Absolute path of the second data-drive file (docker class), if any. */
  dataDrive?: string
  /** Workspace drive backing path (see data-drive.ts). */
  workspaceDrive?: string
  /**
   * Read-only stack-cache drive the VM booted with (SHO-650). Host-wide, shared
   * by every VM; carried so a resume across an agent restart reattaches it.
   */
  stackCache?: string
  /**
   * ETag of the durable source backup this snapshot's workspace descends from,
   * persisted so a local resume across a node-agent restart keeps the lineage
   * that gates the write-side anti-clobber guard (see pool.saveBackupToStore).
   */
  backupEtag?: string
  /**
   * ETag of the durable writable-state archive current when this snapshot was
   * taken. Same role as `backupEtag`, for the database + uploads.
   */
  dataEtag?: string
  /** ETag of the encrypted home-directory archive current when this snapshot was taken. */
  homeEtag?: string
  /** See AssignedVm.publishedDataLoaded. */
  publishedDataLoaded?: boolean
  /** Per-member writable-state archive ETags for workspace runtimes (`dataEtag` per member). */
  memberDataEtags?: Record<string, string>
  /** Per-member source backup ETags for workspace runtimes. */
  memberSourceEtags?: Record<string, string>
  /**
   * ETag of the durable `.git` archive current when this snapshot was taken.
   */
  repoEtag?: string
  /** Lineage of the snapshotted workspace; gates the template anti-clobber check on a deferred push. */
  workspaceOrigin?: 'template' | 'backup' | 'snapshot'
  /** Taken on a staged rootfs and promoted at activation: the durable copy is still to be pushed. */
  durablePending?: boolean
  /**
   * This snapshot holds work that never reached durable storage — it was taken
   * as the FALLBACK for a retire that refused because the work was not durable
   * (SHO-720, path 2). It must be resumed on its own rootfs and never evicted
   * until a full backup succeeds. Persisted here so the protection survives an
   * agent restart (the GCs read this index, not just the in-memory map).
   */
  holdsUndurableWork?: { step: string; reason: string; since: number }
  /**
   * Why the VM was suspended: the reaper's idle window (`idle`) or an on-demand
   * eviction to make room for another assign on this host (`evicted`). Read back
   * on resume so wake latency can be split by cause. Absent on older entries.
   */
  suspendReason?: 'idle' | 'evicted'
  v: 1
}

export class CacheIndex {
  private dir: string

  constructor(snapDir: string) {
    this.dir = join(snapDir, 'index')
    mkdirSync(this.dir, { recursive: true })
  }

  private path(projectId: string): string {
    return join(this.dir, `${encodeURIComponent(projectId)}.json`)
  }

  put(entry: CacheEntry): void {
    // atomic-ish: write tmp then rename so a reader never sees a torn file.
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

  get(projectId: string): CacheEntry | null {
    const p = this.path(projectId)
    if (!existsSync(p)) return null
    try {
      return JSON.parse(readFileSync(p, 'utf8')) as CacheEntry
    } catch {
      return null
    }
  }

  touch(projectId: string, at = Date.now()): void {
    const e = this.get(projectId)
    if (e) {
      e.lastAccessAt = at
      this.put(e)
    }
  }

  remove(projectId: string): void {
    rmSync(this.path(projectId), { force: true })
  }

  /** All valid entries; silently skips corrupt files. */
  all(): CacheEntry[] {
    const out: CacheEntry[] = []
    let names: string[] = []
    try {
      names = readdirSync(this.dir)
    } catch {
      return out
    }
    for (const name of names) {
      if (!name.endsWith('.json') || name.endsWith('.tmp')) continue
      try {
        const e = JSON.parse(readFileSync(join(this.dir, name), 'utf8')) as CacheEntry
        if (e && e.projectId) out.push(e)
      } catch {
        /* skip corrupt */
      }
    }
    return out
  }
}
