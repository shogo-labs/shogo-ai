// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * The source a publish ships, proven before the revision rolls (SHO-736).
 *
 * A published pod restores the source of ITS OWN environment — the repo under
 * `<projectId>/published/<environment>/repo.git.tar.gz` (or, when it cannot,
 * that environment's `project-src.tar.gz`) — and checks out the
 * `published/<subdomain>` tag. Both objects are written by the runtime that holds
 * the project, which is NOT always able to write them: a metal guest has no S3
 * credentials, so its `git-flush` can neither persist the repo nor snapshot the
 * archive — it only warns. That is how three consecutive revisions of one project
 * booted the same hours-old archive while every deployment row named the new
 * commit.
 *
 * So the publish asks the substrate that hosts the EDITING runtime to write both
 * copies and AWAITS it, then stamps the source it got with the sha it will put on
 * the pod. A publish that cannot write or read back the source refuses with
 * {@link PublishedSourceStaleError} instead of rolling a revision that serves
 * something else — the previous revision keeps serving, which is the outcome the
 * caller can act on.
 */

import { writeTextToS3, readTextFromS3, copyS3Object } from '../s3'
import {
  publishedSourceArchiveKey,
  publishedSourceStampKey,
} from '@shogo/shared-runtime/repo-store'

/**
 * The publish could not make the published runtime boot the code being
 * published. Refusing beats reporting a deployment that serves older code.
 */
export class PublishedSourceStaleError extends Error {
  readonly code = 'published_source_stale'
  constructor(message: string) {
    super(message)
    this.name = 'PublishedSourceStaleError'
  }
}

/** One runtime's repo write, as the host/controller reports it. */
export interface PublishedSourceRepoWrite {
  written: boolean
  sha: string | null
  reason?: string
}

export interface PreparePublishedSourceInput {
  projectId: string
  /**
   * The published environment this publish rolls. Every object it writes lives
   * under that environment's prefix, so publishing staging cannot overwrite the
   * source production boots (SHO-737 §A).
   */
  environment: 'production' | 'staging'
  /** The commit this publish tagged; what the deployment row will name. */
  commitSha: string | null
  /** The substrate hosting the EDITING runtime — the only one that can write. */
  editingSubstrate: 'metal' | 'knative'
  /** `published/<subdomain>` — the tag the repo is written at. */
  publishedTag: string
  /** A server-backed app boots this source, so it must be verifiable. */
  serverBacked: boolean
  /**
   * Write the source from the editing runtime and report the repo it wrote.
   * Injected for tests; production resolves the metal controller / knative pod.
   */
  writeSource?: (input: {
    projectId: string
    publishedTag: string
    environment: 'production' | 'staging'
    editingSubstrate: 'metal' | 'knative'
  }) => Promise<{
    repos: PublishedSourceRepoWrite[]
    failed: Array<{ runtimeKey: string; reason: string }>
  }>
  /**
   * Where the source stamp lives. Injected for tests; production uses the
   * workspace bucket, which is where a published pod reads it from.
   */
  stamp?: {
    write(key: string, sha: string): Promise<void>
    read(key: string): Promise<string | null>
  }
  /**
   * Give the environment its own copy of the source archive (SHO-737 §C). The
   * published pod's S3 fallback and the metal published microVM's boot source
   * both read it, so it must be this environment's source and not whichever
   * environment published last. Injected for tests; production copies the
   * archive the write above just refreshed.
   */
  archive?: {
    copy(fromKey: string, toKey: string): Promise<void>
  }
}

export interface PreparePublishedSourceResult {
  /**
   * The sha of the source this publish wrote — stamped on the pod as
   * `SHOGO_PUBLISHED_COMMIT_SHA` and checked against what the pod restores.
   * Null for a publish that has no published runtime to boot it (a static app).
   */
  sourceSha: string | null
  /** Where the stamp landed, for the publish log. */
  stampKey: string
  /** Where the environment's archive fallback landed, for the publish log. */
  archiveKey: string
}

/** The stamp the pod reads back, and the publish verifies, lives next to the source. */
export function publishedSourceStampObjectKey(projectId: string, environment: string): string {
  return publishedSourceStampKey(projectId, environment)
}

/**
 * Make the published source current, then prove it is.
 *
 * Order matters and is the whole point: flush + tag (the caller does that) →
 * write the repo and the archive from the editing runtime → write the stamp →
 * read the stamp back → only then may the revision roll.
 */
export async function preparePublishedSource(
  input: PreparePublishedSourceInput,
): Promise<PreparePublishedSourceResult> {
  const { projectId, commitSha, editingSubstrate, publishedTag, serverBacked, environment } = input
  const stampKey = publishedSourceStampObjectKey(projectId, environment)
  const archiveKey = publishedSourceArchiveKey(projectId, environment)

  // A static app is served from the publish bucket: no runtime boots this source,
  // so there is nothing to write or verify.
  if (!serverBacked) return { sourceSha: null, stampKey, archiveKey }

  // A server-backed app boots its source, so a publish that cannot name it cannot
  // be pinned to one — refuse rather than roll a revision that guesses.
  if (!commitSha) {
    throw new PublishedSourceStaleError(
      `Could not determine the commit to publish for ${projectId}: its runtime reported no HEAD, so the published app cannot be pinned to a source`,
    )
  }

  const write: NonNullable<PreparePublishedSourceInput['writeSource']> =
    input.writeSource ??
    (async (args: {
      projectId: string
      publishedTag: string
      environment: 'production' | 'staging'
      editingSubstrate: 'metal' | 'knative'
    }) => {
      if (args.editingSubstrate !== 'metal') {
        // A Knative pod writes the repo AND the archive itself inside
        // `/agent/git-flush`, with its own S3 credentials — the flush the caller
        // already awaited. There is nothing else to ask it for.
        return { repos: [{ written: true, sha: commitSha }], failed: [] }
      }
      const { getMetalWarmPoolController } = await import('../metal-warm-pool-controller')
      const backup = await getMetalWarmPoolController().backupProjectSource(args.projectId, {
        publishedTag: args.publishedTag,
        environment: args.environment,
      })
      return {
        repos: backup.repos.map((r) => ({ written: r.written, sha: r.sha, reason: r.reason })),
        failed: backup.failed,
      }
    })

  const written = await write({ projectId, publishedTag, environment, editingSubstrate })
  if (written.failed.length) {
    const why = written.failed.map((f) => `${f.runtimeKey}: ${f.reason}`).join('; ')
    throw new PublishedSourceStaleError(`Could not save the project's current source before publishing (${why})`)
  }
  const repos: PublishedSourceRepoWrite[] = written.repos.map((r) => ({
    written: r.written,
    sha: r.sha,
    reason: r.reason,
  }))
  const usable = repos.filter((r) => r.written && r.sha)
  if (!usable.length) {
    const why = repos.length
      ? repos.map((r) => r.reason ?? 'not written').join('; ')
      : `the ${editingSubstrate} runtime holding the project wrote no repo`
    throw new PublishedSourceStaleError(
      `Could not write the source a published app boots from before publishing (${why})`,
    )
  }
  // Every runtime that holds the project must agree on what is being published;
  // two different repos means the publish would ship one of them arbitrarily.
  const sourceSha = usable[0].sha as string
  const disagreed = usable.find((r) => r.sha !== sourceSha)
  if (disagreed) {
    throw new PublishedSourceStaleError(
      `The runtimes holding ${projectId} wrote different sources (${sourceSha.slice(0, 12)} vs ${String(
        disagreed.sha,
      ).slice(0, 12)}); refusing to publish an ambiguous source`,
    )
  }

  // The environment gets its OWN copy of the archive the write above refreshed
  // (SHO-737 §C). The published pod's S3 fallback and the metal published
  // microVM's boot source both read it; left on the legacy per-project key, a
  // staging publish would make it production's fallback source again.
  const bucket = process.env.S3_WORKSPACES_BUCKET
  const archive =
    input.archive ??
    (bucket
      ? {
          copy: (fromKey: string, toKey: string) => copyS3Object(fromKey, toKey, bucket),
        }
      : null)
  if (archive) {
    try {
      await archive.copy(`${projectId}/project-src.tar.gz`, archiveKey)
    } catch (err: any) {
      throw new PublishedSourceStaleError(
        `Could not give the ${environment} environment its own copy of the published source archive ` +
          `(${err?.message ?? err}); refusing to roll a revision whose fallback would be another environment's source`,
      )
    }
  } else {
    console.warn(
      `[Publish] ${projectId}: S3_WORKSPACES_BUCKET is unset — cannot write the ${environment} source archive`,
    )
  }

  // The stamp is what a pod that falls back to the archive verifies, and what
  // this publish reads back to prove the write landed where the pod looks.
  const stamp =
    input.stamp ??
    (bucket
      ? {
          write: (key: string, sha: string) => writeTextToS3(key, `${sha}\n`, 'text/plain', bucket),
          read: (key: string) => readTextFromS3(key, bucket),
        }
      : null)
  if (!stamp) {
    // Without the workspace bucket the pod cannot restore a repo at all; that is
    // a configuration problem, not a stale source, and the caller logs it.
    console.warn(`[Publish] ${projectId}: S3_WORKSPACES_BUCKET is unset — cannot stamp the published source`)
    return { sourceSha, stampKey, archiveKey }
  }
  await stamp.write(stampKey, sourceSha)
  const readBack = ((await stamp.read(stampKey).catch(() => '')) ?? '').trim()
  if (readBack !== sourceSha) {
    throw new PublishedSourceStaleError(
      `The published source stamp for ${projectId} reads back as ${readBack.slice(0, 12) || 'nothing'} instead of ${sourceSha.slice(0, 12)}; refusing to roll a revision that cannot verify its source`,
    )
  }
  return { sourceSha, stampKey, archiveKey }
}
