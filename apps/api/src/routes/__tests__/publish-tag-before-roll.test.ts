// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// SHO-707 §A — a republish after `github/pull` served the OLD source.
//
// The publish tagged `published/<subdomain>` AFTER `substrate.publish()` rolled
// the revision. The pod that roll creates restores the durable repo and checks
// that tag out on boot, so it checked out the *previous* publish's pointer and
// served code one publish behind — silently, because the S3 fallback archive was
// equally stale (Layer 2 is suppressed in `git_only` mode, so a `git pull` never
// rewrote it).
//
// These cases drive the real `startPublish` pipeline against an in-memory
// Project/PublishedEnvironment table and a fake substrate, so what is asserted is
// the order that matters: the tag (and the archive snapshot) are written BEFORE
// the roll, from the commit the pull produced, and a roll that fails puts the
// pointer back on the commit that is still live.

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
  // The publish asks this for the substrate hosting the EDITING runtime — the
  // only one that can write the source a published pod boots (SHO-736 §A).
  getProjectSubstrate: async () => ({ kind: 'knative' }),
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

describe('a publish tags the commit it ships before the revision rolls (SHO-707 §A)', () => {
  it('writes the pointer tag and the archive snapshot before the roll, from HEAD', async () => {
    const result = await publishAndWait('p1', { subdomain: 'learn-shogo' })

    expect(result.ok).toBe(true)
    // The one order that makes the booting pod see this commit: tag first.
    expect(ORDER.indexOf('tag')).toBeGreaterThanOrEqual(0)
    expect(ORDER.indexOf('tag')).toBeLessThan(ORDER.indexOf('roll'))
    expect(ORDER).not.toContain('restore-pointer')

    const tag = flushCalls.find((c) => Array.isArray(c.tags) && c.tags.length > 0)!
    expect(tag).toBeDefined()
    expect(tag.tags!.map((t) => t.name)).toEqual([
      expect.stringMatching(/^publish\/learn-shogo\/\d+$/),
      'published/learn-shogo',
    ])
    // The S3 fallback must be refreshed in the same round trip — otherwise a pod
    // that takes it serves the previous publish's source.
    expect(tag.snapshotArchive).toBe(true)

    // The project row records the tagged commit, not the superseded one.
    expect(projectRow.publishedCommitSha).toBe('sha-pulled')
    expect(projectRow.publishStatus).toBe('live')
  })

  it('tags exactly once for the publish (no second flush after the roll)', async () => {
    await publishAndWait('p1', { subdomain: 'learn-shogo' })
    expect(flushCalls.filter((c) => c.tags || c.deleteTags)).toHaveLength(1)
  })

  it('puts the pointer back on the live commit when the roll fails', async () => {
    substratePublish = async () => {
      ORDER.push('roll')
      throw new Error('image build refused: base image pull denied')
    }

    const result = await publishAndWait('p1', { subdomain: 'learn-shogo' })

    expect(result.ok).toBe(false)
    // The tag was already written, so it must be undone — a pod restarting after
    // a refused publish must not boot a commit nothing deployed.
    expect(restoreCalls).toEqual([{ subdomain: 'learn-shogo', sha: 'sha-previous' }])
    expect(ORDER.indexOf('restore-pointer')).toBeGreaterThan(ORDER.indexOf('roll'))
    expect(projectRow.publishedCommitSha).toBe('sha-previous')
    expect(projectRow.publishStatus).toBe('failed')
  })

  it('does not tag when the pod cannot resolve a HEAD', async () => {
    flushWritesTags = false

    const result = await publishAndWait('p1', { subdomain: 'learn-shogo' })

    expect(result.ok).toBe(true)
    // Nothing was tagged, so nothing can be restored: the previous pointer — the
    // one the live deployment names — is left alone.
    expect(restoreCalls).toEqual([])
    expect(projectRow.publishedCommitSha).toBe('sha-previous')
  })

  it('never touches the pod repo for an uploaded bundle', async () => {
    const files = new Map([['index.html', Buffer.from('<html>static</html>')]])

    const result = await publishAndWait('p1', { subdomain: 'learn-shogo' }, {
      kind: 'uploaded',
      files,
      serverBacked: false,
    })

    expect(result.ok).toBe(true)
    expect(flushCalls).toEqual([])
    expect(ORDER).toEqual(['roll'])
  })
})
