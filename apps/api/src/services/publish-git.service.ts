// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Published-commit git tags.
 *
 * A publish writes two tags into the project's durable repo (pod-owned): an
 * immutable `publish/<subdomain>/<unix-ts>` history entry, and the stable
 * `published/<subdomain>` pointer the commit graph resolves "what's live" from.
 * The pod owns the repo, so both are created by `/agent/git-flush` and the API
 * only records the resulting HEAD.
 *
 * Lives here (not in `routes/publish.ts`) because the project-delete teardown
 * also has to drop the pointer — and a hook must not import a route module.
 */

import { publishStepTimeouts } from '@shogo/shared-runtime/publish-timeouts'
import { deriveProjectRuntimeToken } from '../lib/project-runtime-token'

/**
 * Force the runtime pod to flush its git sync so the published source is
 * committed + pushed into the durable repo. Best-effort — a pod in legacy `s3`
 * mode (or with git sync inactive) returns `flushed:false` and we fall back to
 * whatever HEAD the durable repo already holds. Never throws; the publish must
 * still proceed.
 */
export async function flushGitSync(
  projectId: string,
  opts: {
    tags?: Array<{ name: string; message?: string; force?: boolean; ref?: string }>
    deleteTags?: string[]
    /** Also write the S3 project archive from the pod's live workspace. */
    snapshotArchive?: boolean
  } = {},
): Promise<{ sha: string | null; archive?: { written: boolean; bytes: number; reason?: string } | null } | null> {
  const { gitFlushMs } = publishStepTimeouts()
  try {
    const { getProjectPodTarget } = await import('../lib/knative-project-manager')
    const { runtimeFetch } = await import('../lib/runtime-fetch')
    const response = await runtimeFetch({
      logTag: 'publish/git-flush',
      init: {
        method: 'POST',
        headers: {
          'x-runtime-token': await deriveProjectRuntimeToken(projectId),
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          tags: opts.tags,
          deleteTags: opts.deleteTags,
          ...(opts.snapshotArchive ? { snapshotArchive: true } : {}),
        }),
        signal: AbortSignal.timeout(gitFlushMs),
      },
      resolve: async () => {
        const resolved = await getProjectPodTarget(projectId)
        return { url: `${resolved.url}/agent/git-flush`, runtimeKey: resolved.runtimeKey }
      },
    })
    if (!response.ok) {
      console.warn(`[Publish] git-flush returned ${response.status} for ${projectId} (continuing)`)
      return null
    }
    const result = (await response.json().catch(() => ({}))) as {
      sha?: string
      archive?: { written: boolean; bytes: number; reason?: string }
    }
    console.log(`[Publish] git-flush for ${projectId}:`, result)
    return { sha: result.sha ?? null, archive: result.archive ?? null }
  } catch (err: any) {
    console.warn(`[Publish] git-flush failed for ${projectId} (continuing):`, err?.message ?? err)
    return null
  }
}

/**
 * Best-effort removal of the stable `published/<subdomain>` pointer tag (the
 * immutable `publish/<subdomain>/<ts>` history tags are intentionally kept).
 * Used on unpublish/delete so the graph stops marking any commit as live.
 */
export async function deletePublishPointer(projectId: string, subdomain: string): Promise<void> {
  await flushGitSync(projectId, { deleteTags: [`published/${subdomain}`] })
}

/**
 * Move `published/<subdomain>` back to the commit that was live before a publish
 * that tagged it and then failed to roll.
 *
 * A publish has to tag BEFORE the revision rolls (SHO-707 §A), because the pod
 * the roll creates checks the pointer out on boot. That makes the pointer a
 * promise about a deploy that has not happened yet, so a failure has to put it
 * back — otherwise a pod restarting after a refused publish would boot a commit
 * nothing ever deployed. `previousSha === null` (a first publish) deletes it.
 */
export async function restorePublishPointer(
  projectId: string,
  subdomain: string,
  previousSha: string | null,
): Promise<void> {
  if (!previousSha) {
    await flushGitSync(projectId, { deleteTags: [`published/${subdomain}`] })
    return
  }
  await flushGitSync(projectId, {
    tags: [
      {
        name: `published/${subdomain}`,
        message: `Live: ${subdomain} (publish failed, restored)`,
        force: true,
        ref: previousSha,
      },
    ],
  })
}
