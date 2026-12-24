// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// SHO-736 §A — a publish from a METAL-edited project to Knative shipped stale
// source, because the publish never asked the metal host to write anything.
//
// On a metal guest `git-flush` can do neither half of the job: `persistRepoToStore`
// needs S3 credentials the guest does not have, and the archive snapshot needs an
// `s3Sync` that is null there. Both only warned, so the published pod fell back to
// a `project-src.tar.gz` the publish never refreshed — three revisions in a row
// booted the same hours-old archive while every deployment row named the new
// commit.
//
// These cases drive the real `startPublish` pipeline with a metal-edited project
// publishing to Knative, and assert the order that fixes it: flush + tag, then the
// host writes the repo and the archive, then (only if that landed) the roll. A
// publish whose source could not be written is refused instead of shipped.

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { publishInFlightTtlMs } from '@shogo/shared-runtime/publish-status'

process.env.KUBERNETES_SERVICE_HOST = '10.0.0.1'
process.env.PUBLISH_BUCKET = 'test-publish-bucket'
process.env.CLOUDFLARE_API_TOKEN = 'cf-token'
process.env.CLOUDFLARE_PUBLISH_ZONE_ID = 'cf-zone'
delete process.env.SHOGO_LOCAL_MODE
delete process.env.PROJECTS_DB_ADMIN_URL
delete process.env.PUBLISH_DATA_BUCKET
delete process.env.PUBLISH_BUILD_REGISTRY

type ProjectRow = {
  id: string
  workspaceId: string
  publishedSubdomain: string | null
  publishedAt: Date | null
  publishStatus: string
  publishError: string | null
  publishStatusAt: Date | null
  publishedCommitSha: string | null
  publishedAlwaysOn: boolean
  accessLevel: string
  sitePasswordHash: string | null
}

let projectRow: ProjectRow
const envRows: Record<string, any> = {}
const deploymentRows: any[] = []
let deploymentSeq = 0

const prismaApi = {
  project: {
    findUnique: async ({ where }: any) => {
      if (where.id && projectRow && projectRow.id === where.id) return { ...projectRow }
      if (where.publishedSubdomain) {
        return projectRow?.publishedSubdomain === where.publishedSubdomain ? { id: projectRow.id } : null
      }
      return null
    },
    update: async ({ where, data }: any) => {
      if (!projectRow || projectRow.id !== where.id) throw new Error(`no project ${where.id}`)
      Object.assign(projectRow, data)
      return { ...projectRow }
    },
    updateMany: async ({ where, data }: any) => {
      if (!projectRow || projectRow.id !== where.id) return { count: 0 }
      const inFlight = ['building', 'uploading', 'configuring'].includes(projectRow.publishStatus)
      const at = projectRow.publishStatusAt instanceof Date ? projectRow.publishStatusAt.getTime() : 0
      const stale = !at || Date.now() - at > publishInFlightTtlMs()
      if (inFlight && !stale) return { count: 0 }
      Object.assign(projectRow, data)
      return { count: 1 }
    },
  },
  publishedEnvironment: {
    findUnique: async ({ where }: any) => {
      if (where.projectId_name) {
        const { projectId, name } = where.projectId_name
        return Object.values(envRows).find((e) => e.projectId === projectId && e.name === name) ?? null
      }
      if (where.id) return Object.values(envRows).find((e) => e.id === where.id) ?? null
      return null
    },
    create: async ({ data }: any) => {
      const row = {
        id: `penv_${Object.keys(envRows).length + 1}`,
        minReplicas: 0,
        maxReplicas: 1,
        size: 's',
        currentDeploymentId: null,
        publishStatus: 'idle',
        publishError: null,
        ...data,
      }
      envRows[row.id] = row
      return { ...row }
    },
    update: async ({ where, data }: any) => {
      const row = Object.values(envRows).find((e) => e.id === where.id)
      if (!row) throw new Error(`no environment ${where.id}`)
      Object.assign(row, data)
      return { ...row }
    },
    updateMany: async ({ where, data }: any) => {
      const row = Object.values(envRows).find((e) => e.id === where.id)
      if (!row) return { count: 0 }
      const inFlight = ['building', 'uploading', 'configuring'].includes(row.publishStatus)
      const at = row.publishStatusAt instanceof Date ? row.publishStatusAt.getTime() : 0
      const stale = !at || Date.now() - at > publishInFlightTtlMs()
      if (inFlight && !stale) return { count: 0 }
      Object.assign(row, data)
      return { count: 1 }
    },
  },
  publishedDeployment: {
    create: async ({ data }: any) => {
      const row = { id: `pdep_${++deploymentSeq}`, createdAt: new Date(), ...data }
      deploymentRows.push(row)
      return { ...row }
    },
    update: async ({ where, data }: any) => {
      const row = deploymentRows.find((d) => d.id === where.id)
      if (!row) throw new Error(`no deployment ${where.id}`)
      Object.assign(row, data)
      return { ...row }
    },
    updateMany: async ({ where, data }: any) => {
      let count = 0
      for (const row of deploymentRows) {
        if (row.environmentId !== where.environmentId) continue
        if (where.id?.not && row.id === where.id.not) continue
        if (where.status && row.status !== where.status) continue
        Object.assign(row, data)
        count++
      }
      return { count }
    },
    findUnique: async ({ where }: any) => deploymentRows.find((d) => d.id === where.id) ?? null,
  },
  customDomain: { findMany: async () => [] },
}

mock.module('../../lib/prisma', () => ({ prisma: prismaApi, SubscriptionStatus: {}, BillingInterval: {} }))
mock.module('../../lib/publish-storage', () => ({
  PUBLISH_BUCKET: 'test-publish-bucket',
  PUBLISH_DATA_BUCKET: null,
  publishS3Client: { send: async () => ({}) },
  deletePublishedStaticBundle: async () => {},
  deletePublishedDataArchive: async () => {},
}))

const substrateCalls: Array<{ projectId: string; opts: any }> = []
let substratePublish: (projectId: string, opts: any) => Promise<any>
mock.module('../../lib/substrate/router', () => ({
  // The project is EDITED on a metal runtime and published to Knative — the case
  // that shipped stale source (SHO-736).
  getProjectSubstrate: async () => ({ kind: 'metal' }),
  unpublishProjectEverywhere: async () => {},
  getPublishSubstrate: async () => ({
    kind: 'knative',
    publish: async (projectId: string, opts: any) => {
      substrateCalls.push({ projectId, opts })
      return substratePublish(projectId, opts)
    },
    setPublishedAlwaysOn: async () => {},
  }),
}))

/**
 * The metal host's `/backup-source`, as the publish sees it through the
 * controller. `ORDER` is the assertion again: the host must write the source
 * BEFORE the revision rolls, and the publish must refuse when it could not.
 */
const backupCalls: Array<{ projectId: string; publishedTag?: string; environment?: string }> = []
let backupResult: (projectId: string) => Promise<any>
mock.module('../../lib/metal-warm-pool-controller', () => ({
  getMetalWarmPoolController: () => ({
    backupProjectSource: async (projectId: string, opts: any = {}) => {
      backupCalls.push({
        projectId,
        ...(opts.publishedTag ? { publishedTag: opts.publishedTag } : {}),
        ...(opts.environment ? { environment: opts.environment } : {}),
      })
      ORDER.push('backup')
      return backupResult(projectId)
    },
  }),
  getMetalPublishedUrl: async () => ({ url: 'http://metal.invalid' }),
}))

const podUrl = 'http://pod.invalid'
mock.module('../../lib/knative-project-manager', () => ({
  getProjectPodUrl: async () => podUrl,
  getProjectPodTarget: async () => ({ url: podUrl, runtimeKey: 'ws:proj:test' }),
  mergePatchKnativeService: async () => {},
  getKnativeProjectManager: () => ({}),
}))
mock.module('../../lib/project-runtime-token', () => ({ deriveProjectRuntimeToken: async () => 'rt-test' }))
mock.module('../../services/billing.service', () => ({
  canPublishSubdomain: async () => true,
  canEnableAlwaysOn: async () => ({ allowed: true, planAllows: true, allowance: 1, used: 0 }),
  getAlwaysOnAllowanceForWorkspace: async () => 1,
  countAlwaysOnUsed: async () => 0,
}))

/**
 * The pod's `/agent/git-flush`. The ORDER array is the assertion: a tag written
 * after the roll is the bug (SHO-707 §A).
 */
const ORDER: string[] = []
const flushCalls: Array<{ tags?: any[]; deleteTags?: string[]; snapshotArchive?: boolean }> = []
const restoreCalls: Array<{ subdomain: string; sha: string | null }> = []
/** What the pod's HEAD is — i.e. the commit `github/pull` left behind. */
let headSha = 'sha-pulled'
let flushWritesTags = true

mock.module('../../services/publish-git.service', () => ({
  flushGitSync: async (_projectId: string, opts: any = {}) => {
    flushCalls.push(opts)
    ORDER.push(opts.tags || opts.deleteTags ? 'tag' : 'flush')
    return {
      sha: flushWritesTags ? headSha : null,
      archive: { written: true, bytes: 2048 },
    }
  },
  restorePublishPointer: async (_projectId: string, subdomain: string, sha: string | null) => {
    restoreCalls.push({ subdomain, sha })
    ORDER.push('restore-pointer')
  },
  deletePublishPointer: async () => {},
  syncProjectToGit: async () => {},
}))
mock.module('../../services/checkpoint.service', () => ({ recordCheckpointForCommit: async () => {} }))
mock.module('../../services/conversation-activity', () => ({ recordProjectPublished: async () => {} }))
mock.module('../../services/published-environments.service', () => ({
  ensureProductionEnvironment: async (projectId: string, subdomain: string) => {
    const key = `${projectId}:production`
    if (!envRows[key]) {
      envRows[key] = {
        id: `penv_${Object.keys(envRows).length + 1}`,
        projectId,
        name: 'production',
        subdomain,
        minReplicas: 0,
        maxReplicas: 1,
        size: 's',
        currentDeploymentId: null,
        publishStatus: 'idle',
        publishError: null,
      }
    }
    return envRows[key]
  },
  getEnvironment: async (projectId: string, name: string) => envRows[`${projectId}:${name}`] ?? null,
  createStagingEnvironment: async (projectId: string) => {
    const key = `${projectId}:staging`
    if (!envRows[key]) {
      envRows[key] = {
        id: `penv_${Object.keys(envRows).length + 1}`,
        projectId,
        name: 'staging',
        subdomain: 'my-app--staging',
        minReplicas: 0,
        maxReplicas: 1,
        size: 's',
        currentDeploymentId: null,
        publishStatus: 'idle',
        publishError: null,
      }
    }
    return { ok: true, value: envRows[key] }
  },
  scaleSettingsOf: () => ({ minReplicas: 0, maxReplicas: 1, size: 's' }),
}))
mock.module('../../services/published-ops.service', () => ({
  setEnvironmentPublishStatus: async (environmentId: string, status: string, error?: string | null) => {
    const row = Object.values(envRows).find((e) => e.id === environmentId)
    if (!row) throw new Error(`no environment ${environmentId}`)
    row.publishStatus = status
    row.publishError = error ?? null
  },
  resolvePublishedImageRef: () => 'img-default',
}))

const realFetch = globalThis.fetch
function stubPodFetch() {
  globalThis.fetch = (async (input: any) => {
    const url = String(input)
    if (url.includes('/agent/server-info')) {
      return new Response(JSON.stringify({ serverBacked: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    if (url.includes('/agent/publish-build')) {
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }
    if (url.includes('/agent/dist-files')) {
      return new Response(
        JSON.stringify([{ path: 'index.html', content: Buffer.from('<html>live</html>').toString('base64') }]),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('purge_cache')) {
      return new Response('{}', { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }) as any
}

const { startPublish } = await import('../publish')

async function publishAndWait(projectId: string, opts: any, fileSource?: any) {
  const started = await startPublish(projectId, opts, fileSource)
  if (!started.ok) {
    return { ok: false as const, status: started.status, code: started.code!, message: started.message! }
  }
  return await started.finished!
}

beforeEach(() => {
  for (const key of Object.keys(envRows)) delete envRows[key]
  deploymentRows.length = 0
  deploymentSeq = 0
  substrateCalls.length = 0
  flushCalls.length = 0
  restoreCalls.length = 0
  ORDER.length = 0
  backupCalls.length = 0
  backupResult = async () => ({
    saved: ['ws:proj:p1'],
    failed: [],
    unreachable: [],
    repos: [{ hostId: 'host-1', runtimeKey: 'ws:proj:p1', written: true, etag: '"repo-1"', sha: 'source-sha' }],
  })
  headSha = 'sha-pulled'
  flushWritesTags = true
  projectRow = {
    id: 'p1',
    workspaceId: 'ws-a',
    publishedSubdomain: 'learn-shogo',
    publishedAt: new Date(Date.now() - 86_400_000),
    publishStatus: 'live',
    publishError: null,
    publishStatusAt: null,
    // The previous publish: exactly the commit the pod kept booting.
    publishedCommitSha: 'sha-previous',
    publishedAlwaysOn: false,
    accessLevel: 'anyone',
    sitePasswordHash: null,
  }
  envRows['p1:production'] = {
    id: 'penv_prod',
    projectId: 'p1',
    name: 'production',
    subdomain: 'learn-shogo',
    minReplicas: 0,
    maxReplicas: 1,
    size: 's',
    currentDeploymentId: 'pdep_previous',
    publishStatus: 'live',
    publishError: null,
  }
  deploymentRows.push({
    id: 'pdep_previous',
    environmentId: 'penv_prod',
    commitSha: 'sha-previous',
    imageRef: 'img@sha256:old',
    status: 'ready',
  })
  substratePublish = async (_projectId, opts) => {
    ORDER.push('roll')
    return {
      serverBacked: opts.serverBacked,
      substrate: 'knative',
      url: 'http://published-p1.svc.cluster.local',
      revisionName: 'published-p1-00009',
      imageRef: 'img@sha256:new',
      awaitReady: async () => ({ ready: true }),
    }
  }
  stubPodFetch()
})

afterEach(() => {
  globalThis.fetch = realFetch
  mock.restore()
})

describe('a metal-edited publish writes its source before the revision rolls (SHO-736 §A)', () => {
  it('asks the metal host for the repo + archive before the roll, at the published tag', async () => {
    const result = await publishAndWait('p1', { subdomain: 'learn-shogo' })

    expect(result.ok).toBe(true)
    // The order that makes the booting pod see this source: tag, then source,
    // then the roll. A source written after the roll is the bug.
    expect(ORDER.indexOf('tag')).toBeGreaterThanOrEqual(0)
    expect(ORDER.indexOf('backup')).toBeGreaterThan(ORDER.indexOf('tag'))
    expect(ORDER.indexOf('roll')).toBeGreaterThan(ORDER.indexOf('backup'))

    // The host writes the source under the ENVIRONMENT the publish rolls, so a
    // staging publish cannot overwrite the source production boots (SHO-737 §A).
    expect(backupCalls).toEqual([
      { projectId: 'p1', publishedTag: 'published/learn-shogo', environment: 'production' },
    ])
  })

  it('stamps the source sha the host wrote on the substrate, not the editing commit', async () => {
    await publishAndWait('p1', { subdomain: 'learn-shogo' })

    // A metal-edited project's published source is a project-rooted snapshot of
    // its tree, so the sha the pod can verify is the one the host reported.
    expect(substrateCalls).toHaveLength(1)
    expect(substrateCalls[0].opts.sourceSha).toBe('source-sha')
  })

  it('refuses to roll when the host could not write the source', async () => {
    backupResult = async () => ({
      saved: [],
      failed: [{ hostId: 'host-1', runtimeKey: 'ws:proj:p1', reason: 'ENOSPC writing the repo' }],
      unreachable: [],
      repos: [],
    })

    const result = await publishAndWait('p1', { subdomain: 'learn-shogo' })

    expect(result.ok).toBe(false)
    // The refusal is named, not a generic configure failure: nothing rolled and
    // the previous revision keeps serving the code it already has.
    expect((result as any).code).toBe('published_source_stale')
    expect((result as any).status).toBe(503)
    expect(ORDER).not.toContain('roll')
    expect(substrateCalls).toEqual([])
    expect(projectRow.publishStatus).toBe('failed')
    // The pointer was already moved, so it goes back to the live commit.
    expect(restoreCalls).toEqual([{ subdomain: 'learn-shogo', sha: 'sha-previous' }])
  })

  it('refuses to roll when the host wrote no repo at all', async () => {
    backupResult = async () => ({
      saved: ['ws:proj:p1'],
      failed: [],
      unreachable: [],
      repos: [{ hostId: 'host-1', runtimeKey: 'ws:proj:p1', written: false, etag: null, sha: null, reason: 'no repo to export' }],
    })

    const result = await publishAndWait('p1', { subdomain: 'learn-shogo' })

    expect(result.ok).toBe(false)
    expect((result as any).code).toBe('published_source_stale')
    expect(ORDER).not.toContain('roll')
    expect(projectRow.publishStatus).toBe('failed')
  })

  it('never asks the host for an uploaded bundle (no source on this side)', async () => {
    const files = new Map([['index.html', Buffer.from('<html>static</html>')]])

    const result = await publishAndWait('p1', { subdomain: 'learn-shogo' }, {
      kind: 'uploaded',
      files,
      serverBacked: false,
    })

    expect(result.ok).toBe(true)
    expect(backupCalls).toEqual([])
    expect(ORDER).toEqual(['roll'])
  })
})
