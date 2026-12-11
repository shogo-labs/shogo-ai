// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Host-side fetch + GUARDED write of a project's encrypted home-directory
 * archive (`{projectId}/home-state.enc`): the guest's `~/.ssh`, `~/.oci`,
 * `~/.kube`, `~/.config`, ... (see packages/agent-runtime/src/home-state.ts).
 *
 * The bytes are opaque here. The guest encrypts them with a per-project key
 * before they leave the VM, so this module only moves ciphertext, and the
 * write guard is the same one `project-data-archive.ts` uses: a workspace may
 * replace only the exact archive it hydrated from, or create one where none
 * exists. A VM whose home hydrate failed is booting on an empty home, and the
 * guard is what stops that empty home from being exported over the real one.
 *
 * No daily restore points: this is credentials and tool config, small and
 * rewritten rarely, and the bucket's noncurrent-version retention already
 * covers an accidental overwrite.
 */

import { describeObject, type ArchiveRef } from './archive-ref'
import type { MetalConfig } from './config'
import { dataS3Target, planDataWrite, type DataLineage, type DataWriteOutcome } from './project-data-archive'
import { archiveBodySha256, archiveBodySize, type ArchiveBody } from './archive-body'
import { quarantinedCopy, quarantineDailyCap, type QuarantineBookkeeping } from './quarantine'
import { conditionalPutObject } from './s3-conditional'
import { workspaceS3 } from './workspace-archive'

/**
 * Hard ceiling on an encrypted home archive. Matches the guest's packed limit
 * (64 MiB) plus header room; anything larger could not be handed back anyway.
 *
 * Must move with `HOME_STATE_MAX_PACKED_BYTES` in
 * `packages/agent-runtime/src/home-state.ts` — a host cap below the guest's
 * silently refuses bytes the guest was willing to produce, which is how the old
 * 16 MiB pair aborted 25–29 workspaces an hour (SHO-711). A test in
 * `pool-home-caps.test.ts` asserts the two agree.
 */
export const HOME_STATE_MAX_BYTES = 64 * 1024 * 1024 + 1024

const CONTENT_TYPE = 'application/octet-stream'

/** Durable key for a project's encrypted home-directory archive. */
export function homeStateKey(projectId: string): string {
  return `${projectId}/home-state.enc`
}

/** Quarantine key for a home export we refused to write. Shares the `conflict/` TTL rule. */
export function homeStateQuarantineKey(projectId: string): string {
  const rand = Math.random().toString(36).slice(2, 8)
  return `conflict/${projectId}/${Date.now()}-${rand}-home.enc`
}

/** Describe the archive without downloading it. Null when absent; transport errors propagate. */
export async function describeHomeStateArchive(
  projectId: string,
  cfg: MetalConfig,
  expiresInSec: number,
): Promise<ArchiveRef | null> {
  const s3 = workspaceS3(cfg)
  if (!s3) return null
  return describeObject(s3.client, homeStateKey(projectId), expiresInSec)
}

async function quarantine(
  projectId: string,
  bytes: ArchiveBody,
  cfg: MetalConfig,
  bookkeeping?: QuarantineBookkeeping,
): Promise<string | null> {
  const s3 = workspaceS3(cfg)
  if (!s3) return null
  const key = homeStateQuarantineKey(projectId)
  return quarantinedCopy({
    projectId,
    kind: 'home',
    body: { size: archiveBodySize(bytes), sha256: () => archiveBodySha256(bytes) },
    key,
    write: (k) => s3.client.write(k, bytes, { type: CONTENT_TYPE }).then(() => {}),
    state: bookkeeping?.state,
    onChange: bookkeeping?.onChange,
    dailyCap: quarantineDailyCap(cfg),
  })
}

/**
 * Write a project's encrypted home archive under the lineage guard. Same
 * outcomes and `preserveOnRefusal` semantics as `uploadProjectDataGuarded`.
 */
export async function uploadHomeStateGuarded(
  projectId: string,
  bytes: ArchiveBody,
  opts: { lineage: DataLineage; preserveOnRefusal?: boolean; quarantine?: QuarantineBookkeeping },
  cfg: MetalConfig,
): Promise<DataWriteOutcome> {
  const size = archiveBodySize(bytes)
  if (size > HOME_STATE_MAX_BYTES) {
    return { status: 'too-large', bytes: size, limit: HOME_STATE_MAX_BYTES }
  }

  const plan = planDataWrite(opts.lineage)
  if (plan.action === 'refuse') {
    const qkey = opts.preserveOnRefusal ? await quarantine(projectId, bytes, cfg, opts.quarantine) : null
    return { status: 'refused', reason: plan.reason, quarantineKey: qkey }
  }

  const target = dataS3Target(cfg)
  if (!target) return { status: 'skipped' }

  const result = await conditionalPutObject({
    target,
    key: homeStateKey(projectId),
    body: bytes,
    contentType: CONTENT_TYPE,
    precondition: plan.action === 'compare-and-swap' ? { ifMatch: plan.ifMatch } : { ifNoneMatch: '*' },
  })

  if (result.status === 'ok') {
    return plan.action === 'create-only'
      ? { status: 'created', etag: result.etag }
      : { status: 'written', etag: result.etag }
  }

  const qkey = opts.preserveOnRefusal ? await quarantine(projectId, bytes, cfg, opts.quarantine) : null
  return {
    status: 'conflict',
    quarantineKey: qkey,
    reason: plan.action === 'create-only' ? 'raced-create' : 'lineage',
  }
}
