// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * One image per commit (SHO-308 §2).
 *
 * Publishing a server app used to boot a pod that hydrated its source and then
 * ran `bun install`, `prisma generate` and a Vite build before it could answer
 * a request. That is why a published app could not autoscale: every replica —
 * and every cold start after scale-to-zero — paid the same ~30 s. So the build
 * moves to publish time, once per commit, as an in-cluster BuildKit Job:
 *
 *   artifact tarball (from the editing runtime) → S3 → Job → OCIR → digest
 *
 * The digest is what the deployment row records and the ksvc runs, so
 * `rollback`/`promote` are traffic switches and the same commit never builds
 * twice (`reused: true`).
 *
 * Everything that needs a cluster is behind {@link PublishedBuildDeps}, so the
 * decision logic — reuse, gating, digest, failure tail — is testable without
 * one. The failure modes are explicit codes rather than thrown strings because
 * they land in the environment's `publishStatus`/`publishError` and in the
 * Deployment tab.
 */

import { existsSync, readFileSync } from 'fs'
import {
  digestOfImageRef,
  publishedImageDigestRef,
  publishedImageRepository,
  publishedImageTagRef,
} from '@shogo/shared-runtime/published-image-ref'
import { prisma } from '../lib/prisma'
import { runtimeFetch } from '../lib/runtime-fetch'
import {
  publishedBuildPollIntervalMs,
  publishedBuildSetup,
  publishedImageBuildTimeoutMs,
  type PublishedBuildConfig,
} from '../lib/published-build-config'
import {
  buildJobName,
  buildLogTail,
  buildPublishedImageJob,
  digestFromTerminationMessage,
  type BuildKitJobObject,
} from '../lib/published-build-job'
import { PUBLISHED_DOCKERFILE_NAME, publishedDockerfile } from '../lib/published-dockerfile'
import {
  publishArtifactInlineMaxBytes,
  publishArtifactMaxBytes,
  publishArtifactUploadTimeoutMs,
} from '@shogo/shared-runtime/publish-timeouts'

export type PublishedBuildFailureCode =
  | 'build_not_configured'
  | 'artifact_missing'
  | 'artifact_too_large'
  | 'build_failed'
  | 'build_timeout'
  | 'build_digest_missing'
  /** The runtime handed back a SQLite build context for a Postgres environment. */
  | 'postgres_context_failed'

export interface PublishedImageReady {
  ok: true
  /** Digest-pinned ref — what the ksvc runs and the deployment row records. */
  imageRef: string
  imageDigest: string
  repository: string
  /** True when the commit's image already existed (no Job was run). */
  reused: boolean
}

export interface PublishedImageFailure {
  ok: false
  code: PublishedBuildFailureCode
  message: string
  /** Last lines of the build log, for `publishError` and the Deployment tab. */
  logTail?: string
}

export type EnsurePublishedImageResult = PublishedImageReady | PublishedImageFailure

export interface EnsurePublishedImageInput {
  projectId: string
  environmentId: string
  /** Used for the artifact key, matching the rest of the publish bucket layout. */
  subdomain: string
  commitSha: string
  createdBy?: string | null
  /**
   * The database the published app will use. A Postgres app requires a
   * different image from a SQLite app of the same commit — they differ in
   * `src/lib/db.tsx` — so the driver is part of the image identity (SHO-551 B).
   */
  dbProvider?: 'sqlite' | 'postgres'
  /**
   * The caller already ran the app build for this publish, so the runtime's
   * publish staging dir is current. Skips the redundant build inside
   * `uploadArtifact` — a second full Vite/Expo build that the publish step
   * before this one has just done.
   */
  alreadyBuilt?: boolean
  /** Test seam: skip the poll delay. */
  pollIntervalMs?: number
  timeoutMs?: number
}

/**
 * What the service needs from the outside world. Defaulted in
 * {@link defaultDeps}; tests pass fakes so the decision logic can be exercised
 * without a cluster, S3 or a live runtime.
 */
export interface PublishedBuildDeps {
  config: () => { ok: boolean; config: PublishedBuildConfig | null; missing: string[] }
  findReusableImage: (input: { projectId: string; commitSha: string; variant?: string }) => Promise<{ imageRef: string; imageDigest: string } | null>
  uploadArtifact: (input: {
    projectId: string
    subdomain: string
    commitSha: string
    alreadyBuilt?: boolean
    dbProvider?: 'sqlite' | 'postgres'
  }) => Promise<{ url: string; bytes?: number } | { error: string; code?: PublishedBuildFailureCode }>
  createJob: (job: BuildKitJobObject) => Promise<void>
  readJob: (name: string, namespace: string) => Promise<{
    status: 'running' | 'succeeded' | 'failed'
    message?: string | null
    logTail?: string | null
  }>
  deleteJob: (name: string, namespace: string) => Promise<void>
  /**
   * Whether the registry push Secret the build Job mounts exists.
   *
   * It is a documented per-region operator step, not something the repo can
   * create (`docs/runbooks/published-images.md` §1). A missing Secret does not
   * fail the build — the pod never starts, so the Job sits until
   * `activeDeadlineSeconds` fires and the publish reports the useless
   * "the build exceeded its deadline" (SHO-551 AC 9, prod-us 2026-12-10).
   */
  pushSecretExists: (name: string, namespace: string) => Promise<boolean>
  sleep: (ms: number) => Promise<void>
  log: (message: string) => void
}

/**
 * Ensure the commit has an image, building it if needed.
 *
 * Never throws for an expected failure: a publish that cannot build must be
 * refused with a code the agent can act on (`build_failed` with a log tail),
 * not a 500.
 */
export async function ensurePublishedImage(
  input: EnsurePublishedImageInput,
  overrides: Partial<PublishedBuildDeps> = {},
): Promise<EnsurePublishedImageResult> {
  const deps: PublishedBuildDeps = { ...defaultDeps(), ...overrides }
  const commitSha = input.commitSha.trim()
  if (!commitSha) {
    return { ok: false, code: 'build_failed', message: 'Publish has no commit sha to build' }
  }

  const setup = deps.config()
  if (!setup.ok || !setup.config) {
    return {
      ok: false,
      code: 'build_not_configured',
      message: `Per-commit image builds are not configured for this region (missing ${setup.missing.join(', ')})`,
    }
  }
  const config = setup.config

  // A Postgres image differs from a SQLite image of the same commit (the db
  // driver is baked in), so the variant is part of the reuse key (SHO-551 B).
  const variant = input.dbProvider === 'postgres' ? 'pg' : undefined

  // The image does not depend on the environment — only env vars differ — so a
  // commit built for staging is the same image production runs. The variant is
  // part of the reuse key, because the db driver is baked into the image (SHO-551 B):
  // the default `findReusableImage` filters on the recorded tag, and this check
  // makes a deps implementation that returns the wrong variant unusable rather
  // than silently serving a SQLite client to a Postgres pod.
  const reusable = await deps.findReusableImage({ projectId: input.projectId, commitSha, variant })
  const { publishedImageCommitTag: commitTagFn } = await import('@shogo/shared-runtime/published-image-ref')
  const expectedTag = commitTagFn(commitSha, variant)
  // A tag ref carries the variant as its suffix. A digest-pinned ref carries no
  // variant, so it cannot be attributed to this publish shape and is not reused.
  const reusableMatchesVariant = !!reusable?.imageRef.endsWith(`:${expectedTag}`)
  if (reusable?.imageDigest && reusableMatchesVariant) {
    deps.log(`[PublishedBuild] Reusing ${reusable.imageDigest} for ${input.projectId}@${commitSha.slice(0, 8)}`)
    return {
      ok: true,
      imageRef: reusable.imageRef,
      imageDigest: reusable.imageDigest,
      repository: publishedImageRepository({ ...config, projectId: input.projectId }),
      reused: true,
    }
  }

  const artifact = await deps.uploadArtifact({
    projectId: input.projectId,
    subdomain: input.subdomain,
    commitSha,
    alreadyBuilt: input.alreadyBuilt === true,
    dbProvider: input.dbProvider,
  })
  if ('error' in artifact) {
    return {
      ok: false,
      code: artifact.code ?? 'artifact_missing',
      message:
        artifact.code === 'artifact_too_large'
          ? artifact.error
          : `Could not read the publish artifact from the editing runtime: ${artifact.error}`,
    }
  }

  const imageRef = publishedImageTagRef({ ...config, projectId: input.projectId, commitSha, variant })
  // A build whose push Secret is missing never starts a pod: the Job waits out
  // `activeDeadlineSeconds` and the publish reports "the build exceeded its
  // deadline", which names neither the Secret nor the namespace. Say what to do
  // instead — checked here, after the reuse path, so an image that already
  // exists still publishes in a region whose credentials were rotated away.
  if (!(await deps.pushSecretExists(config.registrySecret, config.k8sNamespace))) {
    return {
      ok: false,
      code: 'build_not_configured',
      message:
        `Per-commit image builds are not configured for this region: the registry push Secret ` +
        `"${config.registrySecret}" does not exist in namespace "${config.k8sNamespace}". ` +
        'Create it from the region’s pull secret (docs/runbooks/published-images.md §1).',
    }
  }
  const jobName = buildJobName(input.projectId, commitSha, variant)
  const job = buildPublishedImageJob({
    projectId: input.projectId,
    commitSha,
    variant,
    jobName,
    imageRef,
    artifactUrl: artifact.url,
    namespace: config.k8sNamespace,
    registrySecret: config.registrySecret,
    builderImage: config.builderImage,
    dockerfile: publishedDockerfile(),
    dockerfileName: PUBLISHED_DOCKERFILE_NAME,
    activeDeadlineSeconds: Math.ceil((input.timeoutMs ?? publishedImageBuildTimeoutMs()) / 1000),
  })

  // A Job name that already exists is either a previous attempt that timed out
  // (its pod may still be running) or a crash-looping one. Recreate it rather
  // than joining it: the API's wait is what decides success, and a stale Job
  // that "succeeds" would report an older digest.
  //
  // The delete is asynchronous, so a create can still land on the terminating
  // object — retry briefly instead of failing a publish on that race.
  await deps.deleteJob(jobName, config.k8sNamespace).catch(() => undefined)
  let created = false
  let createError: any = null
  for (let attempt = 0; attempt < 5 && !created; attempt++) {
    try {
      await deps.createJob(job)
      created = true
    } catch (err: any) {
      createError = err
      if (err?.statusCode !== 409 && err?.code !== 409) break
      await deps.sleep(1000)
    }
  }
  if (!created) {
    return {
      ok: false,
      code: 'build_failed',
      message: `Could not start the image build: ${createError?.message ?? String(createError)}`,
    }
  }

  const timeoutMs = input.timeoutMs ?? publishedImageBuildTimeoutMs()
  const pollMs = input.pollIntervalMs ?? publishedBuildPollIntervalMs()
  const deadline = Date.now() + timeoutMs
  let last: Awaited<ReturnType<PublishedBuildDeps['readJob']>> | null = null

  while (Date.now() < deadline) {
    await deps.sleep(pollMs)
    try {
      last = await deps.readJob(jobName, config.k8sNamespace)
    } catch (err: any) {
      // A transient read failure is not a build failure — keep waiting.
      deps.log(`[PublishedBuild] read of ${jobName} failed: ${err?.message ?? err}`)
      continue
    }
    if (last.status === 'succeeded') break
    if (last.status === 'failed') {
      await deps.deleteJob(jobName, config.k8sNamespace).catch(() => undefined)
      return {
        ok: false,
        code: 'build_failed',
        message: last.message ? `Image build failed: ${last.message}` : 'Image build failed',
        logTail: buildLogTail(last.logTail),
      }
    }
  }

  if (last?.status !== 'succeeded') {
    await deps.deleteJob(jobName, config.k8sNamespace).catch(() => undefined)
    return {
      ok: false,
      code: 'build_timeout',
      message: `Image build did not finish in ${Math.round(timeoutMs / 1000)}s`,
      logTail: buildLogTail(last?.logTail),
    }
  }

  // The metadata JSON normally arrives as the termination message, but the
  // wrapper also echoes it to the log, so a build that reported its digest but
  // whose message was dropped still pins correctly instead of failing.
  const digest =
    digestFromTerminationMessage(last.message) ??
    digestFromTerminationMessage(last.logTail) ??
    digestOfImageRef(last.message) ??
    digestOfImageRef(last.logTail)
  if (!digest) {
    return {
      ok: false,
      code: 'build_digest_missing',
      message: 'The image build finished but reported no digest — refusing to publish an unpinned image',
      logTail: buildLogTail(last.message),
    }
  }

  const repository = publishedImageRepository({ ...config, projectId: input.projectId })
  const pinned = publishedImageDigestRef(repository, digest)
  deps.log(`[PublishedBuild] Built ${pinned} for ${input.projectId}@${commitSha.slice(0, 8)}`)
  return { ok: true, imageRef: pinned, imageDigest: digest, repository, reused: false }
}

// ============================================================================
// Default (cluster-backed) dependencies
// ============================================================================

function defaultDeps(): PublishedBuildDeps {
  return {
    config: () => publishedBuildSetup(),
    findReusableImage: findReusableImage,
    uploadArtifact: uploadPublishedArtifact,
    createJob: async (job) => {
      const api = await batchApi()
      await api.createNamespacedJob({ namespace: job.metadata.namespace, body: job as any })
    },
    readJob: async (name, namespace) => readJobStatus(name, namespace),
    pushSecretExists: async (name, namespace) => {
      const k8s = await import('@kubernetes/client-node')
      const api = kubeConfig(k8s).makeApiClient(k8s.CoreV1Api)
      try {
        await api.readNamespacedSecret({ name, namespace })
        return true
      } catch (err: any) {
        // 404 is the case this exists for: the Job would never start.
        if (err?.response?.statusCode === 404 || err?.code === 404 || err?.statusCode === 404) return false
        // Anything else (RBAC, API hiccup) must not refuse a build that may work:
        // the Job's own outcome is still the authority.
        return true
      }
    },
    deleteJob: async (name, namespace) => {
      const api = await batchApi()
      await api.deleteNamespacedJob({
        name,
        namespace,
        propagationPolicy: 'Background',
      })
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (message) => console.log(message),
  }
}

/**
 * The commit's image if this project (in any environment) already has one, for
 * **this build variant**.
 *
 * `imageDigest` is what makes reuse safe: a tag can be moved, a digest cannot.
 * The variant is in the key too, because the database driver is baked into the
 * image — reusing a SQLite build for a Postgres publish (or the reverse) boots a
 * pod with the wrong driver, and the recorded `:<sha>` / `:<sha>-pg` tag is the
 * only place that distinction is stored (SHO-551 B, QA round 1).
 */
async function findReusableImage(input: {
  projectId: string
  commitSha: string
  variant?: string
}): Promise<{ imageRef: string; imageDigest: string } | null> {
  // Deployments hang off environments, and there is no relation from a
  // deployment back to the project — so resolve the project's environments
  // first rather than matching another project's commit.
  const environments = await (prisma as any).publishedEnvironment.findMany({
    where: { projectId: input.projectId },
    select: { id: true },
  })
  const environmentIds = (environments ?? []).map((row: { id: string }) => row.id)
  if (environmentIds.length === 0) return null

  const { publishedImageCommitTag } = await import('@shogo/shared-runtime/published-image-ref')
  const expectedTag = publishedImageCommitTag(input.commitSha, input.variant)

  const row = await (prisma as any).publishedDeployment.findFirst({
    where: {
      commitSha: input.commitSha,
      environmentId: { in: environmentIds },
      imageDigest: { not: null },
      status: 'ready',
      // Exact tag match, both ways: `:abc123` never matches `:abc123-pg`.
      imageRef: { endsWith: `:${expectedTag}` },
    },
    orderBy: { createdAt: 'desc' },
  })
  if (!row?.imageDigest) return null
  return { imageRef: row.imageRef as string, imageDigest: row.imageDigest as string }
}

/**
 * Where the commit's build context lives in object storage.
 *
 * The runtime uploads it (SHO-485 §2b), so `key` is all the API needs: the
 * bytes never cross this process, and the Job gets a presigned GET.
 */
export interface PublishedArtifactRef {
  key: string
  bytes: number
}

/**
 * Read the build context from the runtime, with the one fallback that is safe.
 *
 * `alreadyBuilt` means the publish flow already ran the app build, so the
 * runtime's publish staging dir should be current. It is not always there:
 * older runtimes ignore `keep=true` and delete the dir after `/agent/dist-files`
 * (the bug that broke every server-backed staging publish on 2026-11-08), and a
 * metal rootfs lags the API, so a pod can be running the old handler. In that
 * one case — `dist_not_found` on an artifact we expected to exist — rebuild once
 * and retry once. No other fallback: a real build failure must surface as one.
 */
export interface ArtifactFetchDeps {
  requestArtifact: (
    projectId: string,
  ) => Promise<{ ok: true; ref: PublishedArtifactRef } | { ok: false; status: number; body: string }>
  rebuild: (projectId: string) => Promise<{ success: boolean; error?: string }>
  log: (message: string) => void
}

function isDistNotFound(result: { ok: false; status: number; body: string }): boolean {
  return result.status === 404 && result.body.includes('dist_not_found')
}

function describeArtifactFailure(result: { status: number; body: string }): string {
  return `artifact request failed: ${result.status} ${result.body.slice(0, 200)}`
}

/**
 * How many bytes a base64 string decodes to, without decoding it.
 *
 * Used to refuse an inline artifact *before* `Buffer.from` — the guard has to
 * work on a string too large to decode (SHO-536).
 */
function decodedBase64Bytes(base64: string): number {
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((base64.length * 3) / 4) - padding)
}

export async function fetchPublishedArtifact(
  input: { projectId: string; alreadyBuilt?: boolean },
  deps: ArtifactFetchDeps,
): Promise<{ ref: PublishedArtifactRef } | { error: string }> {
  const first = await deps.requestArtifact(input.projectId)
  if (first.ok) return { ref: first.ref }

  if (input.alreadyBuilt === true && isDistNotFound(first)) {
    deps.log(
      `[PublishedBuild] ${input.projectId}: the runtime has no publish build output after the app build ` +
        '(an older runtime deleted it) — rebuilding once',
    )
    const rebuilt = await deps.rebuild(input.projectId)
    if (!rebuilt.success) {
      return { error: `the publish build failed on retry: ${rebuilt.error ?? 'unknown error'}` }
    }
    const second = await deps.requestArtifact(input.projectId)
    if (second.ok) return { ref: second.ref }
    return { error: describeArtifactFailure(second) }
  }

  return { error: describeArtifactFailure(first) }
}

/**
 * Have the editing runtime put the commit's build context in the publish
 * bucket, then hand the Job a presigned GET.
 *
 * The runtime produces the archive (`/agent/publish-artifact`) because it owns
 * both halves: the source, and the root-based `dist/` its own publish build
 * just emitted. Building the context here instead would mean re-implementing
 * the Vite/Expo publish build in the API.
 *
 * It also uploads it (SHO-485 §2b): the API names the bucket and key, the
 * runtime writes them with its own client and answers `{ key, bytes }`. When
 * the runtime has no object store it writes them through a presigned PUT the
 * API mints here (SHO-536). The old contract — a base64 tarball in a JSON body
 * — is still understood, because an API rolls out before the runtimes it talks
 * to, and the reverse must not break a publish either; above
 * {@link publishArtifactInlineMaxBytes} it is refused by name rather than
 * decoded into a V8 string that cannot exist.
 *
 * The artifact is a build input, not a served asset, so it lives under
 * `artifacts/` and is only ever read by the Job.
 */
export async function uploadPublishedArtifact(input: {
  projectId: string
  subdomain: string
  commitSha: string
  alreadyBuilt?: boolean
  /** SHO-551 B: when 'postgres', tells the runtime to swap the schema and db.ts in the build context. */
  dbProvider?: 'sqlite' | 'postgres'
}): Promise<{ url: string; bytes?: number } | { error: string; code?: PublishedBuildFailureCode }> {
  try {
    // The publish flow builds the app before it gets here, so the runtime's
    // publish staging dir is already current. Only the redeploy/cutover paths,
    // which never ran a build, need one.
    if (!input.alreadyBuilt) {
      const { triggerBuildWithRetry } = await import('../routes/publish')
      const built = await triggerBuildWithRetry(input.projectId)
      if (!built.success) return { error: built.error ?? 'the publish build failed' }
    }

    const bucket = (process.env.PUBLISH_BUCKET || '').trim()
    if (!bucket) return { error: 'PUBLISH_BUCKET is not configured' }
    const { getProjectPodTarget } = await import('../lib/knative-project-manager')
    const { deriveProjectRuntimeToken } = await import('../lib/project-runtime-token')
    const { getS3Client } = await import('../lib/s3')
    const target = await getProjectPodTarget(input.projectId)
    // The variant is part of the key: a SQLite context and a Postgres one are
    // different build inputs for the same commit, and reusing the SQLite tar in
    // a Postgres environment is how a LibSQL client ended up talking to
    // projects-pg on staging (SHO-551, QA round 5).
    const artifactVariant = input.dbProvider === 'postgres' ? '-pg' : ''
    const key = `${input.subdomain}/artifacts/${input.commitSha}${artifactVariant}.tar.gz`

    // The runtime may have no object store of its own (a runtime whose env never
    // got `S3_LFS_BUCKET`/`S3_WORKSPACES_BUCKET`), and base64 cannot carry a
    // multi-gigabyte context. Presign a PUT with the same internal client the
    // Job's GET uses, so such a runtime still streams the tar (SHO-536 §A).
    const { getSignedUrl } = await import('@aws-sdk/s3-request-presigner')
    const { PutObjectCommand } = await import('@aws-sdk/client-s3')
    const putUrl = await getSignedUrl(
      getS3Client(),
      new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: 'application/gzip' }),
      { expiresIn: 3600 },
    )

    const requestArtifact = async (projectId: string) => {
      const query = new URLSearchParams({ projectId, bucket, key, putUrl })
      if (input.dbProvider === 'postgres') query.set('db', 'postgres')
      const res = await runtimeFetch({
        logTag: 'publish/artifact',
        init: {
          headers: { 'x-runtime-token': await deriveProjectRuntimeToken(projectId) },
          signal: AbortSignal.timeout(publishArtifactUploadTimeoutMs()),
        },
        resolve: async () => ({
          url: `${target.url}/agent/publish-artifact?${query.toString()}`,
          runtimeKey: target.runtimeKey ?? null,
        }),
      })
      if (!res.ok) {
        const body = await res.text().catch(() => '')
        return { ok: false as const, status: res.status, body }
      }
      const body = (await res.json()) as {
        key?: string
        bytes?: number
        archive?: string
        message?: string
        dbContext?: string
        offload?: { skipped?: string }
      }
      if (input.dbProvider === 'postgres' && body.dbContext !== 'postgres') {
        // The runtime tarred a SQLite context for a Postgres environment — an
        // older runtime that ignores `db=postgres`. The API rolls out before the
        // runtimes, so this has to be caught on this side as well: shipping it
        // loses every write made on another pod (SHO-551, QA round 5).
        return {
          ok: false as const,
          status: 502,
          body:
            'the runtime did not produce a Postgres build context for this environment' +
            (body.dbContext ? ` (it reported "${body.dbContext}")` : ' (it reported none)') +
            ' — the published pod would run a SQLite client against the Postgres database',
        }
      }
      if (body.offload?.skipped === 'no_object_store') {
        console.warn(
          `[PublishedBuild] ${projectId}: the runtime has no object store, so the project's media ` +
            'stayed in the build context',
        )
      }
      if (body.key && typeof body.bytes === 'number') {
        return { ok: true as const, ref: { key: body.key, bytes: body.bytes } }
      }
      // An older runtime: it uploaded nothing and handed us the whole tarball.
      // Take it in once, here, so the streaming contract stays the one the rest
      // of this file sees.
      if (body.archive) {
        // Refuse above the inline cap *before* decoding. `Buffer.from` on the
        // string is the same 2^31−1 limit that killed the publish this card is
        // about; a named refusal beats a V8 crash (SHO-536 §A).
        const decodedBytes = decodedBase64Bytes(body.archive)
        if (decodedBytes > publishArtifactInlineMaxBytes()) {
          return {
            ok: false as const,
            status: 413,
            body:
              `artifact_too_large_for_inline: ${decodedBytes} bytes decoded from ` +
              `${body.archive.length} base64 characters, over the ` +
              `${publishArtifactInlineMaxBytes()} byte inline limit — the artifact must go ` +
              'through object storage',
          }
        }
        const bytes = Buffer.from(body.archive, 'base64')
        if (bytes.length === 0) {
          return { ok: false as const, status: res.status, body: 'artifact tarball was empty' }
        }
        if (bytes.length > publishArtifactMaxBytes()) {
          return {
            ok: false as const,
            status: res.status,
            body: `artifact_too_large: ${bytes.length} bytes exceeds ${publishArtifactMaxBytes()}`,
          }
        }
        await getS3Client().send(
          new PutObjectCommand({ Bucket: bucket, Key: key, Body: bytes, ContentType: 'application/gzip' }),
        )
        return { ok: true as const, ref: { key, bytes: bytes.length } }
      }
      return { ok: false as const, status: res.status, body: body.message ?? 'no artifact' }
    }

    const artifact = await fetchPublishedArtifact(
      { projectId: input.projectId, alreadyBuilt: input.alreadyBuilt },
      {
        requestArtifact,
        rebuild: async (projectId) => {
          const { triggerBuildWithRetry } = await import('../routes/publish')
          return triggerBuildWithRetry(projectId)
        },
        log: (message) => console.log(message),
      },
    )
    if ('error' in artifact) {
      const tooLarge = artifact.error.includes('artifact_too_large')
      const wrongDb = artifact.error.includes('Postgres build context')
      return {
        error: artifact.error,
        ...(tooLarge ? { code: 'artifact_too_large' as const } : {}),
        ...(wrongDb ? { code: 'postgres_context_failed' as const } : {}),
      }
    }
    if (artifact.ref.bytes === 0) return { error: 'artifact tarball was empty' }
    if (artifact.ref.bytes > publishArtifactMaxBytes()) {
      return {
        code: 'artifact_too_large',
        error:
          `The publish build context is ${(artifact.ref.bytes / (1024 * 1024)).toFixed(0)} MB, over the ` +
          `${(publishArtifactMaxBytes() / (1024 * 1024)).toFixed(0)} MB limit for an image build. ` +
          'Nothing was built.',
      }
    }

    // Presign with the *internal* client: the Job runs inside the cluster and
    // must reach the internal endpoint, not the public one.
    const { GetObjectCommand } = await import('@aws-sdk/client-s3')
    const url = await getSignedUrl(getS3Client(), new GetObjectCommand({ Bucket: bucket, Key: artifact.ref.key }), {
      expiresIn: 3600,
    })
    return { url, bytes: artifact.ref.bytes }
  } catch (err: any) {
    return { error: err?.message ?? String(err) }
  }
}

async function batchApi(): Promise<any> {
  const k8s = await import('@kubernetes/client-node')
  return kubeConfig(k8s).makeApiClient(k8s.BatchV1Api)
}

/**
 * In-cluster config when this API runs as a pod, local kubeconfig otherwise.
 * Same rule as `eval-job-manager` / `knative-project-manager`, kept local
 * because the module-level helpers there are not exported.
 */
function kubeConfig(k8s: typeof import('@kubernetes/client-node')): any {
  const kc = new k8s.KubeConfig()
  const dir = '/var/run/secrets/kubernetes.io/serviceaccount'
  const caPath = `${dir}/ca.crt`
  const tokenPath = `${dir}/token`
  if (existsSync(caPath) && existsSync(tokenPath)) {
    kc.loadFromOptions({
      clusters: [
        {
          name: 'in-cluster',
          server: `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`,
          caData: Buffer.from(readFileSync(caPath, 'utf8')).toString('base64'),
        },
      ],
      users: [{ name: 'in-cluster', token: readFileSync(tokenPath, 'utf8') }],
      contexts: [{ name: 'in-cluster', cluster: 'in-cluster', user: 'in-cluster' }],
      currentContext: 'in-cluster',
    })
  } else {
    kc.loadFromDefault()
  }
  return kc
}

/**
 * Read one build's progress, with the two things a failure needs: which step
 * failed and the tail of its log.
 */
async function readJobStatus(
  name: string,
  namespace: string,
): Promise<{ status: 'running' | 'succeeded' | 'failed'; message?: string | null; logTail?: string | null }> {
  const k8s = await import('@kubernetes/client-node')
  const kc = kubeConfig(k8s)
  const batch = kc.makeApiClient(k8s.BatchV1Api)
  const core = kc.makeApiClient(k8s.CoreV1Api)

  const job = await batch.readNamespacedJob({ name, namespace })
  const status = (job as any)?.status ?? {}
  if (status.succeeded && status.succeeded > 0) {
    // The digest lives in the build container's termination message, so a
    // "succeeded" read that carries no message is useless: the caller would
    // treat every finished build as `build_digest_missing`.
    const pod = await firstJobPod(core, namespace, name)
    return {
      status: 'succeeded',
      message: terminationMessageOf(pod) ?? null,
      logTail: await podLogTail(core, namespace, name),
    }
  }
  if ((status.failed ?? 0) > 0) {
    return { status: 'failed', message: failureReason(job), logTail: await podLogTail(core, namespace, name) }
  }

  const pods = await core.listNamespacedPod({ namespace, labelSelector: `job-name=${name}` })
  if (jobPodsVerdict((pods as any)?.items ?? []) === 'failed') {
    return { status: 'failed', message: failureReason(job), logTail: await podLogTail(core, namespace, name) }
  }
  return { status: 'running' }
}

/**
 * What the build pods say while the Job itself reports neither outcome.
 *
 * A container that exited non-zero (or was killed or evicted) is a failure, so
 * the API does not wait out the whole timeout for a build that cannot finish.
 * A clean exit is not: the Job controller sets `status.succeeded` a moment
 * after the pod terminates, and reading that gap as a failure threw away a
 * build whose image had already been pushed (SHO-308, staging, 2026-11-08).
 */
export function jobPodsVerdict(pods: any[]): 'running' | 'failed' {
  for (const pod of pods) {
    if (pod?.status?.phase === 'Failed') return 'failed'
    const statuses = [...(pod?.status?.initContainerStatuses ?? []), ...(pod?.status?.containerStatuses ?? [])]
    for (const c of statuses) {
      const exitCode = c?.state?.terminated?.exitCode
      if (typeof exitCode === 'number' && exitCode !== 0) return 'failed'
    }
  }
  return 'running'
}

function failureReason(job: any): string | null {
  const conditions = job?.status?.conditions ?? []
  const failed = conditions.find((c: any) => c.type === 'Failed')
  if (failed?.message) return failed.message
  const deadline = conditions.find((c: any) => c.reason === 'DeadlineExceeded')
  if (deadline) return 'the build exceeded its deadline'
  return null
}

async function firstJobPod(core: any, namespace: string, jobName: string): Promise<any | null> {
  try {
    const pods = await core.listNamespacedPod({ namespace, labelSelector: `job-name=${jobName}` })
    return (pods as any)?.items?.[0] ?? null
  } catch {
    return null
  }
}

/**
 * The build container's termination message.
 *
 * `terminationMessagePath` is the metadata JSON (see published-build-job.ts),
 * so this is normally the digest document itself; a container that never
 * started leaves it empty and the caller falls back to the log.
 */
function terminationMessageOf(pod: any): string | null {
  const statuses = pod?.status?.containerStatuses ?? []
  const buildkit = statuses.find((c: any) => c?.name === 'buildkit') ?? statuses[0]
  const message = buildkit?.state?.terminated?.message
  return typeof message === 'string' && message.trim() ? message : null
}

async function podLogTail(core: any, namespace: string, jobName: string): Promise<string | null> {
  try {
    const pods = await core.listNamespacedPod({ namespace, labelSelector: `job-name=${jobName}` })
    const pod = (pods as any)?.items?.[0]
    if (!pod?.metadata?.name) return null
    const log = await core.readNamespacedPodLog({
      name: pod.metadata.name,
      namespace,
      container: 'buildkit',
      tailLines: 40,
    })
    return typeof log === 'string' ? log : String(log ?? '')
  } catch {
    return null
  }
}
