// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

process.env.AI_PROXY_SECRET = process.env.AI_PROXY_SECRET || 'test-secret-knative-do-not-use-in-prod'
process.env.BETTER_AUTH_SECRET = process.env.BETTER_AUTH_SECRET || 'test-better-auth-secret-knative'
/**
 * Knative Project Manager — unit tests.
 *
 * Strategy: replace `@kubernetes/client-node` with a stub via `withK8sExports`
 * so the manager can exercise its full state machine (create / status /
 * domain-mapping / scale / delete / list) without a real cluster, and
 * replace the side-effect modules it imports (Prisma, Cloudflare DNS,
 * database.service) with deterministic no-ops.
 *
 *   bun test apps/api/src/__tests__/knative-project-manager.test.ts
 */

import { describe, test, expect, beforeAll, beforeEach, afterAll, mock } from 'bun:test'
import { withK8sExports, type K8sCallLog } from './helpers/k8s-mock'
import { withPrismaExports } from './helpers/prisma-mock-exports'
// The warm-pool claim serializes via withAdvisoryLock on a DEDICATED pg
// connection. Rather than mock.module the shared advisory-lock module (which
// is process-global in Bun and would corrupt advisory-lock.test.ts), we
// override only its default client acquisition through a reset-able test seam.
import { __setAdvisoryLockAcquireClientForTests } from '../lib/advisory-lock'

// Force kubernetes-mode for the lifetime of this test file. `isKubernetes()`
// reads `KUBERNETES_SERVICE_HOST` lazily so we can set it before importing
// the manager.
// Clear env vars that leak into pod runners (staging/prod set SHOGO_API_URL,
// API_URL, etc. via the runtime's outer env, which would otherwise short-circuit
// the manager's `process.env.API_URL || process.env.SHOGO_API_URL || `http://api.${systemNamespace}.svc.cluster.local``
// fallback and make tests fail when run inside a Shogo agent pod).
delete process.env.API_URL
delete process.env.SHOGO_API_URL
delete process.env.SYSTEM_NAMESPACE
delete process.env.SHOGO_PUBLIC_API_URL
process.env.KUBERNETES_SERVICE_HOST = '10.0.0.1'
process.env.KUBERNETES_SERVICE_PORT = '443'
process.env.PREVIEW_BASE_DOMAIN = 'example.com'
process.env.PREVIEW_ENVIRONMENT = 'dev'
process.env.PROJECT_NAMESPACE = 'shogo-test'
process.env.SHOGO_LOCAL_MODE = 'false'

const capture: K8sCallLog = []

// `customObjects.getNamespacedCustomObject` powers `getStatus`, etc.
// We control its response per-test via these mutable shared variables.
let customGetResponse: any = null
let customGetError: any = null
let customListResponse: any = { items: [] }
let createConflict = false
let createConflictOnce = false
let deleteNotFound = false
let projectRecordResponse: any = null
let workspaceInstanceSize = 'small'
let queryRawRows: any[] = [{ acquired: true }]
const executeRawCalls: string[] = []
const projectUpdateCalls: any[] = []
const advisoryLockCalls: { key: bigint }[] = []
let warmPoolMock: any

mock.module('@kubernetes/client-node', () => withK8sExports({
  CustomObjectsApi: {
    getNamespacedCustomObject: async () => {
      if (customGetError) throw customGetError
      return customGetResponse
    },
    listNamespacedCustomObject: async () => customListResponse,
    createNamespacedCustomObject: async (args: any) => {
      capture.push({ api: 'CustomObjectsApi', method: 'createNamespacedCustomObject', args: [args] })
      if (createConflict || createConflictOnce) {
        createConflictOnce = false
        const err: any = new Error('AlreadyExists')
        err.code = 409
        err.body = { reason: 'AlreadyExists' }
        throw err
      }
      return { body: {} }
    },
    deleteNamespacedCustomObject: async (args: any) => {
      capture.push({ api: 'CustomObjectsApi', method: 'deleteNamespacedCustomObject', args: [args] })
      if (deleteNotFound) {
        const err: any = new Error('NotFound')
        err.code = 404
        throw err
      }
      return { body: {} }
    },
    patchNamespacedCustomObject: async (args: any) => {
      capture.push({ api: 'CustomObjectsApi', method: 'patchNamespacedCustomObject', args: [args] })
      return { body: {} }
    },
  },
  CoreV1Api: {
    deleteNamespacedPersistentVolumeClaim: async (args: any) => {
      capture.push({ api: 'CoreV1Api', method: 'deleteNamespacedPersistentVolumeClaim', args: [args] })
      const err: any = new Error('NotFound')
      err.code = 404
      throw err
    },
  },
  capture,
}))

let projectKnativeServiceName: string | null = null
let customDomainRows: { hostname: string }[] = []
let customDomainFindManyArgs: any[] = []
mock.module('../lib/prisma', () => withPrismaExports({
  prisma: {
    project: {
      findUnique: async (args: any) => {
        const select = args?.select ?? {}
        if ('templateId' in select || 'settings' in select || 'workspace' in select) {
          return projectRecordResponse
        }
        if ('workspaceId' in select && !('knativeServiceName' in select)) {
          return { workspaceId: projectRecordResponse?.workspaceId ?? 'ws-1' }
        }
        return { knativeServiceName: projectKnativeServiceName }
      },
      update: async (args: any) => {
        projectUpdateCalls.push(args)
        return {}
      },
    },
    workspace: {
      findUnique: async () => ({ instanceSize: workspaceInstanceSize }),
    },
    customDomain: {
      findMany: async (args: any) => {
        customDomainFindManyArgs.push(args)
        return customDomainRows
      },
    },
    $queryRawUnsafe: async () => queryRawRows,
    $executeRawUnsafe: async (sql: string) => {
      executeRawCalls.push(sql)
      return 1
    },
  },
}))

mock.module('../lib/cloudflare-preview-region-kv', () => ({
  setPreviewRegion: async () => false,
  clearPreviewRegion: async () => false,
}))

mock.module('../services/database.service', () => ({
  provisionDatabase: async () => ({ host: 'pg', database: 'db', username: 'u', password: 'p' }),
  deprovisionDatabase: async () => {},
  getDatabaseUrl: () => null,
}))

mock.module('../lib/ai-proxy-token', () => ({
  generateProxyToken: async () => 'proxy-token-test',
}))

mock.module('../lib/project-user-context', () => ({
  getProjectOwnerUserId: async () => 'owner-user-test',
}))

mock.module('../services/instance.service', () => ({
  buildProjectResourceOverrides: (_workspaceId: string, size: string) => ({
    requests: { memory: `${size}-request-memory`, cpu: `${size}-request-cpu` },
    limits: { memory: `${size}-limit-memory`, cpu: `${size}-limit-cpu` },
    diskSizeLimit: `${size}-disk`,
    minScale: 2,
  }),
}))

mock.module('../config/instance-sizes', () => ({
  applyTechStackFloor: (_size: string, techStackId: string | null) =>
    techStackId === 'expo-app' ? 'mobile-floor' : 'small',
  getMobileDiskSizeLimit: (size: string) => `${size}-mobile-disk`,
  isMobileTechStack: (techStackId: string | null) => techStackId === 'expo-app',
}))

mock.module('../lib/warm-pool-controller', () => ({
  getWarmPoolController: () => warmPoolMock,
}))


// Stub `fetch` so `mergePatchKnativeService`, `updatePreviewDomainMapping`,
// and `healthCheck` calls don't escape the test process.
const originalFetch = globalThis.fetch
let nextFetch: (input?: any) => Response = () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })

beforeAll(() => {
  globalThis.fetch = (async (input?: any) => nextFetch(input) as any) as any
  // Grant the warm-pool claim lock in-memory (no real pg pool). Records the
  // key so tests can assert the claim ran under the advisory lock.
  __setAdvisoryLockAcquireClientForTests(async () => ({
    tryLock: async (key: bigint) => {
      advisoryLockCalls.push({ key })
      return true
    },
    unlock: async () => {},
    release: () => {},
  }))
})

afterAll(() => {
  globalThis.fetch = originalFetch
  // Reset the seam so it never leaks into other test files.
  __setAdvisoryLockAcquireClientForTests(null)
})

beforeEach(() => {
  capture.length = 0
  customGetResponse = null
  customGetError = null
  customListResponse = { items: [] }
  createConflict = false
  deleteNotFound = false
  projectKnativeServiceName = null
  projectRecordResponse = null
  workspaceInstanceSize = 'small'
  queryRawRows = [{ acquired: true }]
  executeRawCalls.length = 0
  projectUpdateCalls.length = 0
  advisoryLockCalls.length = 0
  warmPoolMock = {
    getAssignedPod: () => null,
    getStatus: () => ({ enabled: false }),
    buildProjectEnv: async () => ({ PROJECT_ID: 'p1' }),
    claim: () => null,
    assign: async () => {},
    evictProject: async () => ({ evicted: true }),
  }
  nextFetch = () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
})

// ─── Imports AFTER mocks ─────────────────────────────────────────────────
const {
  KnativeProjectManager,
  getKnativeProjectManager,
  getPreviewSubdomain,
  getPreviewUrl,
  mergePatchKnativeService,
  jsonPatchKnativeService,
} = await import('../lib/knative-project-manager')

// =========================================================================
// Pure helpers
// =========================================================================

describe('getPreviewSubdomain / getPreviewUrl', () => {
  test('non-production format is {id}.preview.{env}.{base}', () => {
    expect(getPreviewSubdomain('abc')).toBe('abc.preview.dev.example.com')
    expect(getPreviewUrl('abc')).toBe('https://abc.preview.dev.example.com')
  })
})

// =========================================================================
// Constructor + simple getters
// =========================================================================

describe('KnativeProjectManager constructor', () => {
  test('honours config overrides', () => {
    const mgr = new KnativeProjectManager({
      namespace: 'custom-ns',
      idleTimeoutSeconds: 60,
      memoryLimit: '4Gi',
      cpuLimit: '2',
      s3WorkspacesBucket: 'my-bucket',
      s3Region: 'eu-central-1',
    })
    // `getProjectPodUrl` exposes the namespace in the assembled URL.
    expect(mgr.getProjectPodUrl('p1')).toBe('http://project-p1.custom-ns.svc.cluster.local')
  })

  test('falls back to environment defaults', () => {
    const mgr = new KnativeProjectManager()
    expect(mgr.getProjectPodUrl('xyz')).toBe('http://project-xyz.shogo-test.svc.cluster.local')
  })
})

describe('getKnativeProjectManager (singleton)', () => {
  test('returns the same instance across calls', () => {
    const a = getKnativeProjectManager()
    const b = getKnativeProjectManager()
    expect(a).toBe(b)
  })
})

// =========================================================================
// resolveProjectPodUrl — uses DB knativeServiceName when present
// =========================================================================

describe('resolveProjectPodUrl', () => {
  test('falls back to project-{id} when DB has no service name', async () => {
    const mgr = new KnativeProjectManager()
    const url = await mgr.resolveProjectPodUrl('proj-1')
    expect(url).toBe('http://project-proj-1.shogo-test.svc.cluster.local')
  })

  test('uses DB knativeServiceName when present', async () => {
    projectKnativeServiceName = 'warm-pool-abc'
    const mgr = new KnativeProjectManager()
    const url = await mgr.resolveProjectPodUrl('proj-1')
    expect(url).toBe('http://warm-pool-abc.shogo-test.svc.cluster.local')
  })
})

// =========================================================================
// getServiceStatus / getStatus
// =========================================================================

describe('getServiceStatus / getStatus', () => {
  test('returns "not exists" when k8s 404s', async () => {
    customGetError = Object.assign(new Error('not found'), { code: 404 })
    const mgr = new KnativeProjectManager()
    const status = await mgr.getStatus('p1')
    expect(status.exists).toBe(false)
    expect(status.ready).toBe(false)
    expect(status.url).toBeNull()
  })

  test('returns ready=true when the Ready condition reports True', async () => {
    customGetResponse = {
      metadata: { creationTimestamp: '2026-01-01T00:00:00Z', generation: 3 },
      status: {
        url: 'http://svc.local',
        actualReplicas: 1,
        conditions: [{ type: 'Ready', status: 'True', message: 'ok' }],
        observedGeneration: 3,
      },
    }
    const mgr = new KnativeProjectManager()
    const status = await mgr.getStatus('p1')
    expect(status.exists).toBe(true)
    expect(status.ready).toBe(true)
    expect(status.url).toBe('http://svc.local')
    expect(status.message).toBe('ok')
  })

  test('returns ready=false when Ready condition is not True', async () => {
    customGetResponse = {
      metadata: {},
      status: { conditions: [{ type: 'Ready', status: 'Unknown' }] },
    }
    const mgr = new KnativeProjectManager()
    const status = await mgr.getStatus('p1')
    expect(status.exists).toBe(true)
    expect(status.ready).toBe(false)
  })

  test('rethrows non-404 errors', async () => {
    customGetError = Object.assign(new Error('boom'), { code: 500 })
    const mgr = new KnativeProjectManager()
    await expect(mgr.getStatus('p1')).rejects.toThrow(/boom/)
  })
})

// =========================================================================
// listProjects / listAllServices
// =========================================================================

describe('listProjects / listAllServices', () => {
  test('listProjects filters items missing the shogo.io/project label', async () => {
    customListResponse = {
      items: [
        {
          metadata: { name: 'project-a', labels: { 'shogo.io/project': 'a' } },
          status: { conditions: [{ type: 'Ready', status: 'True' }], url: 'http://a' },
        },
        // No label — should be filtered out.
        {
          metadata: { name: 'project-anon' },
          status: { conditions: [] },
        },
      ],
    }
    const mgr = new KnativeProjectManager()
    const projects = await mgr.listProjects()
    expect(projects.length).toBe(1)
    expect(projects[0].projectId).toBe('a')
    expect(projects[0].status.ready).toBe(true)
  })

  test('listAllServices keeps services with no project label', async () => {
    customListResponse = {
      items: [
        {
          metadata: { name: 'project-a', labels: { 'shogo.io/project': 'a' } },
          status: { conditions: [{ type: 'Ready', status: 'True' }] },
        },
        {
          metadata: { name: 'warm-pool-1' },
          status: { conditions: [] },
        },
      ],
    }
    const mgr = new KnativeProjectManager()
    const services = await mgr.listAllServices()
    expect(services.length).toBe(2)
  })
})

// =========================================================================
// createPreviewDomainMapping
// =========================================================================

describe('createPreviewDomainMapping', () => {
  test('creates a DomainMapping pointing at project-{id} by default', async () => {
    const mgr = new KnativeProjectManager()
    await mgr.createPreviewDomainMapping('p1')
    const create = capture.find((c) => c.method === 'createNamespacedCustomObject')
    expect(create).toBeDefined()
    const body = create!.args[0].body
    expect(body.metadata.name).toBe('p1.preview.dev.example.com')
    expect(body.spec.ref.name).toBe('project-p1')
  })

  test('honours explicit serviceName override', async () => {
    const mgr = new KnativeProjectManager()
    await mgr.createPreviewDomainMapping('p1', 'warm-pool-xyz')
    const create = capture.find((c) => c.method === 'createNamespacedCustomObject')
    expect(create!.args[0].body.spec.ref.name).toBe('warm-pool-xyz')
  })

  test('on AlreadyExists falls through to updatePreviewDomainMapping', async () => {
    createConflict = true
    // The update path goes via raw fetch, returning 200 by default.
    let patchCalls = 0
    nextFetch = () => {
      patchCalls++
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })
    }
    const mgr = new KnativeProjectManager()
    await mgr.createPreviewDomainMapping('p1', 'new-svc')
    expect(patchCalls).toBeGreaterThan(0)
  })
})

// =========================================================================
// updatePreviewDomainMapping (raw-fetch PATCH path)
// =========================================================================

describe('updatePreviewDomainMapping', () => {
  test('issues a merge-patch PATCH against the DomainMapping endpoint', async () => {
    let lastUrl: string | null = null
    let lastInit: RequestInit | null = null
    nextFetch = () => new Response('{}', { status: 200 })
    globalThis.fetch = (async (input: any, init?: RequestInit) => {
      lastUrl = typeof input === 'string' ? input : input.url
      lastInit = init || null
      return new Response('{}', { status: 200 }) as any
    }) as any
    const mgr = new KnativeProjectManager()
    await mgr.updatePreviewDomainMapping('p1', 'svc-2')
    expect(lastUrl).toContain('/domainmappings/p1.preview.dev.example.com')
    expect((lastInit as any)?.method).toBe('PATCH')
    expect((lastInit as any)?.headers['Content-Type']).toBe('application/merge-patch+json')
    // Restore the file-scope stub for subsequent tests.
    globalThis.fetch = (async (input?: any) => nextFetch(input) as any) as any
  })

  test('on 404 falls through to createPreviewDomainMapping', async () => {
    let createCalled = false
    globalThis.fetch = (async () => new Response('{}', { status: 404 }) as any) as any
    const original = capture.length
    const mgr = new KnativeProjectManager()
    await mgr.updatePreviewDomainMapping('p1', 'svc-2')
    createCalled = capture.slice(original).some((c) => c.method === 'createNamespacedCustomObject')
    expect(createCalled).toBe(true)
    globalThis.fetch = (async (input?: any) => nextFetch(input) as any) as any
  })

  test('non-2xx, non-404 logs and returns without throwing', async () => {
    globalThis.fetch = (async () => new Response('boom', { status: 500 }) as any) as any
    const mgr = new KnativeProjectManager()
    await expect(mgr.updatePreviewDomainMapping('p1', 'svc-2')).resolves.toBeUndefined()
    globalThis.fetch = (async (input?: any) => nextFetch(input) as any) as any
  })
})

// =========================================================================
// deletePreviewDomainMapping
// =========================================================================

describe('deletePreviewDomainMapping', () => {
  test('happy path deletes the DomainMapping', async () => {
    const mgr = new KnativeProjectManager()
    await mgr.deletePreviewDomainMapping('p1')
    expect(capture.some((c) => c.method === 'deleteNamespacedCustomObject')).toBe(true)
  })

  test('swallows 404 errors silently', async () => {
    deleteNotFound = true
    const mgr = new KnativeProjectManager()
    await expect(mgr.deletePreviewDomainMapping('p1')).resolves.toBeUndefined()
  })
})

// =========================================================================
// published DomainMappings for custom hostnames
// =========================================================================

describe('published custom-domain DomainMappings', () => {
  beforeEach(() => {
    customDomainRows = []
  })

  // The k8s mock records each call twice; key on the request object.
  const unique = <T,>(xs: T[]) => [...new Set(xs)]
  const dmCreates = () =>
    unique(
      capture
        .filter((c) => c.method === 'createNamespacedCustomObject' && c.args[0].plural === 'domainmappings')
        .map((c) => c.args[0]),
    ).map((a: any) => a.body)

  test('publishing production also maps every custom hostname to the published service', async () => {
    customDomainRows = [{ hostname: 'acme.example' }, { hostname: 'www.acme.example' }]
    const mgr = new KnativeProjectManager()
    await mgr.createPublishedDomainMapping('acme', 'p1', 'production')
    const bodies = dmCreates()
    expect(bodies.map((b: any) => b.metadata.name)).toEqual(['acme.shogo.one', 'acme.example', 'www.acme.example'])
    const custom = bodies[1]
    expect(custom.spec.ref.name).toBe('published-p1')
    expect(custom.metadata.labels['shogo.io/component']).toBe('published-custom-domain')
    expect(custom.metadata.labels['shogo.io/published-subdomain']).toBe('acme')
  })

  test('a non-production environment does not map custom hostnames', async () => {
    customDomainRows = [{ hostname: 'acme.example' }]
    const mgr = new KnativeProjectManager()
    await mgr.createPublishedDomainMapping('acme--staging', 'p1', 'staging')
    expect(dmCreates().map((b: any) => b.metadata.name)).toEqual(['acme--staging.shogo.one'])
  })

  test('an existing custom-hostname mapping is not an error', async () => {
    customDomainRows = [{ hostname: 'acme.example' }]
    createConflict = true
    const mgr = new KnativeProjectManager()
    await expect(mgr.createPublishedDomainMapping('acme', 'p1', 'production')).resolves.toBeUndefined()
  })

  test('only verified (active) custom hostnames are mapped (SEC-23)', async () => {
    customDomainFindManyArgs = []
    customDomainRows = [{ hostname: 'acme.example' }]
    const mgr = new KnativeProjectManager()
    await mgr.createPublishedDomainMapping('acme', 'p1', 'production')
    expect(customDomainFindManyArgs.at(-1)?.where).toEqual({ projectId: 'p1', status: 'active' })
  })

  test('an existing mapping owned by this project is left alone', async () => {
    createConflictOnce = true
    customGetResponse = {
      metadata: { name: 'acme.example', labels: { 'shogo.io/project': 'p1' } },
      spec: { ref: { name: 'published-p1' } },
    }
    const mgr = new KnativeProjectManager()
    await mgr.createPublishedCustomDomainMapping('acme.example', 'acme', 'p1')
    const deletes = capture.filter((c) => c.method === 'deleteNamespacedCustomObject')
    expect(deletes.length).toBe(0)
    customGetResponse = null
  })

  test("an existing mapping that points at another project's app is replaced (SEC-23)", async () => {
    createConflictOnce = true
    customGetResponse = {
      metadata: { name: 'acme.example', labels: { 'shogo.io/project': 'p-other' } },
      spec: { ref: { name: 'published-p-other' } },
    }
    const mgr = new KnativeProjectManager()
    await mgr.createPublishedCustomDomainMapping('acme.example', 'acme', 'p1')
    const deleted = unique(
      capture.filter((c) => c.method === 'deleteNamespacedCustomObject').map((c) => c.args[0]),
    ).map((a: any) => a.name)
    expect(deleted).toEqual(['acme.example'])
    const last = dmCreates().at(-1)
    expect(last.metadata.name).toBe('acme.example')
    expect(last.spec.ref.name).toBe('published-p1')
    customGetResponse = null
  })

  test('deleting the published mapping also deletes its custom-hostname mappings', async () => {
    customListResponse = { items: [{ metadata: { name: 'acme.example' } }, { metadata: { name: 'www.acme.example' } }] }
    const mgr = new KnativeProjectManager()
    await mgr.deletePublishedDomainMapping('acme')
    const deleted = unique(
      capture.filter((c) => c.method === 'deleteNamespacedCustomObject').map((c) => c.args[0]),
    ).map((a: any) => a.name)
    expect(deleted).toEqual(['acme.shogo.one', 'acme.example', 'www.acme.example'])
  })
})

// =========================================================================
// deleteProject — best-effort cleanup of multiple resources
// =========================================================================

describe('deleteProject', () => {
  test('deletes preview domain + service + legacy PVCs without throwing on 404s', async () => {
    // Cause the Service delete to 404; the legacy PVC stub already 404s.
    deleteNotFound = true
    const mgr = new KnativeProjectManager()
    await expect(mgr.deleteProject('p1')).resolves.toBeUndefined()
  })

  test('also deletes the legacy project-{id} service when DB has a different name', async () => {
    projectKnativeServiceName = 'warm-pool-zz'
    deleteNotFound = false
    const mgr = new KnativeProjectManager()
    await mgr.deleteProject('p1')
    const deleteCalls = capture.filter((c) => c.method === 'deleteNamespacedCustomObject')
    // Expect at least: domainmapping, warm-pool-zz, project-p1
    expect(deleteCalls.length).toBeGreaterThanOrEqual(2)
  })
})

// =========================================================================
// scaleProject
// =========================================================================

describe('scaleProject', () => {
  test('issues a JSON merge-patch with min-scale annotation', async () => {
    let lastInit: any = null
    globalThis.fetch = (async (_input: any, init: any) => {
      lastInit = init
      return new Response('{}', { status: 200 }) as any
    }) as any
    const mgr = new KnativeProjectManager()
    await mgr.scaleProject('p1', 3)
    expect(lastInit.method).toBe('PATCH')
    expect(lastInit.headers['Content-Type']).toBe('application/merge-patch+json')
    const body = JSON.parse(lastInit.body)
    expect(body.spec.template.metadata.annotations['autoscaling.knative.dev/min-scale']).toBe('3')
    globalThis.fetch = (async (input?: any) => nextFetch(input) as any) as any
  })
})

// =========================================================================
// buildKnativeService / patchProjectResources
// =========================================================================

describe('buildKnativeService / patchProjectResources', () => {
  test('builds runtime service env, resources, S3 sync, and runtime auth tokens', async () => {
    process.env.BETTER_AUTH_URL = 'https://studio.example'
    process.env.SHOGO_PUBLIC_API_URL = 'https://api-public.example'
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://otel.example'
    projectRecordResponse = {
      templateId: 'template-a',
      name: 'Agent Name',
      workspaceId: 'ws-1',
      settings: { techStackId: 'expo-app' },
      workspace: { composioScope: 'project' },
    }
    workspaceInstanceSize = 'micro'
    const mgr = new KnativeProjectManager({
      s3WorkspacesBucket: 'workspace-bucket',
      s3Region: 'us-west-2',
      s3Endpoint: 'https://s3.example',
      s3ForcePathStyle: true,
    })

    try {
      const service = await (mgr as any).buildKnativeService('p1')
      const container = service.spec.template.spec.containers[0]
      const env = Object.fromEntries(container.env.filter((e: any) => 'value' in e).map((e: any) => [e.name, e.value]))

      expect(service.metadata.name).toBe('project-p1')
      // TEMPLATE_ID was removed from the env contract by the marketplace
      // consolidation (build-project-env.ts:48–51). Pods now derive
      // their template/stack state from settings.techStackId only — and
      // that derivation happens inside buildProjectEnv on the warm-pool
      // path, not here. The inline buildKnativeService path (see
      // knative-project-manager.ts:1057) intentionally doesn't surface
      // TECH_STACK_ID either; it's read by warm-pool assignment.
      expect(env.TEMPLATE_ID).toBeUndefined()
      expect(env.AGENT_NAME).toBe('Agent Name')
      expect(env.WORKSPACE_ID).toBe('ws-1')
      expect(env.COMPOSIO_USER_SCOPE).toBe('project')
      expect(env.AI_PROXY_URL).toBe('http://api.shogo-system.svc.cluster.local/api/ai/v1')
      expect(env.TOOLS_PROXY_URL).toBe('http://api.shogo-system.svc.cluster.local/api/tools')
      expect(env.AI_PROXY_TOKEN).toBe('proxy-token-test')
      expect(env.BETTER_AUTH_URL).toBe('https://studio.example')
      expect(env.SHOGO_PUBLIC_API_URL).toBe('https://api-public.example')
      expect(env.S3_WORKSPACES_BUCKET).toBe('workspace-bucket')
      expect(env.S3_ENDPOINT).toBe('https://s3.example')
      expect(env.S3_FORCE_PATH_STYLE).toBe('true')
      expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://otel.example')
      expect(container.resources).toEqual({
        requests: { memory: 'mobile-floor-request-memory', cpu: 'mobile-floor-request-cpu' },
        limits: { memory: 'mobile-floor-limit-memory', cpu: 'mobile-floor-limit-cpu' },
      })
      expect(service.spec.template.spec.volumes[0].emptyDir.sizeLimit).toBe('mobile-floor-mobile-disk')
      expect(service.spec.template.metadata.annotations['autoscaling.knative.dev/min-scale']).toBe('2')
    } finally {
      delete process.env.BETTER_AUTH_URL
      delete process.env.SHOGO_PUBLIC_API_URL
      delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT
    }
  })

  test('patchProjectResources updates resources, disk size, min-scale, and removes legacy scheduling', async () => {
    customGetResponse = {
      spec: {
        template: {
          metadata: { annotations: { 'autoscaling.knative.dev/min-scale': '1' } },
          spec: {
            containers: [{ resources: {} }],
            volumes: [{ name: 'project-data', emptyDir: { sizeLimit: '2Gi' } }],
            nodeSelector: { dedicated: 'legacy' },
            tolerations: [{ key: 'legacy' }],
          },
        },
      },
    }
    const mgr = new KnativeProjectManager()

    await mgr.patchProjectResources('p1', {
      requests: { memory: '1Gi', cpu: '250m' },
      limits: { memory: '2Gi', cpu: '1' },
      diskSizeLimit: '10Gi',
      minScale: 0,
    })

    const replace = capture.find((c) => c.method === 'replaceNamespacedCustomObject')
    const body = replace!.args[0].body
    expect(body.spec.template.spec.containers[0].resources).toEqual({
      requests: { memory: '1Gi', cpu: '250m' },
      limits: { memory: '2Gi', cpu: '1' },
    })
    expect(body.spec.template.spec.volumes[0].emptyDir.sizeLimit).toBe('10Gi')
    expect(body.spec.template.metadata.annotations['autoscaling.knative.dev/min-scale']).toBe('0')
    expect(body.spec.template.spec.nodeSelector).toBeUndefined()
    expect(body.spec.template.spec.tolerations).toBeUndefined()
  })

  test('patchProjectResources returns on missing services and no-container services', async () => {
    customGetError = { response: { statusCode: 404 } }
    const mgr = new KnativeProjectManager()
    await expect(mgr.patchProjectResources('missing', {})).resolves.toBeUndefined()

    customGetError = null
    customGetResponse = { spec: { template: { spec: { containers: [] } } } }
    await expect(mgr.patchProjectResources('no-container', {})).resolves.toBeUndefined()
  })
})

// =========================================================================
// Published services and mappings
// =========================================================================

describe('published service helpers', () => {
  test('createPublishedService creates nginx static service and returns cluster URL', async () => {
    process.env.PUBLISH_BUCKET = 'published-bucket'
    const mgr = new KnativeProjectManager({
      s3Region: 'eu-west-1',
      s3Endpoint: 'https://s3.internal',
    })
    try {
      const url = await mgr.createPublishedService('p1', 'my-app')
      const create = capture.find((c) => c.method === 'createNamespacedCustomObject')
      const body = create!.args[0].body
      expect(url).toBe('http://published-p1.shogo-test.svc.cluster.local')
      expect(body.metadata.name).toBe('published-p1')
      expect(body.spec.template.spec.initContainers[0].command[2]).toContain('s3://published-bucket/my-app/')
      expect(body.spec.template.spec.initContainers[0].env).toContainEqual({
        name: 'AWS_ENDPOINT_URL',
        value: 'https://s3.internal',
      })
      expect(body.spec.template.spec.containers[0].image).toBe('nginx:alpine')
    } finally {
      delete process.env.PUBLISH_BUCKET
    }
  })

  test('createPublishedService merge-patches on AlreadyExists conflicts', async () => {
    createConflict = true
    // The republish update goes through mergePatchKnativeService (raw fetch), so
    // capture the request to prove it is a PATCH and not the PUT that needs a
    // resourceVersion (SHO-350).
    const fetches: { url: string; init: any }[] = []
    globalThis.fetch = (async (input: any, init?: any) => {
      fetches.push({ url: typeof input === 'string' ? input : input.url, init })
      return new Response('{}', { status: 200 })
    }) as any

    try {
      const mgr = new KnativeProjectManager()

      await mgr.createPublishedService('p1', 'my-app')

      const patches = fetches.filter((f) => f.init?.method === 'PATCH')
      expect(patches).toHaveLength(1)
      expect(patches[0].url).toContain('/apis/serving.knative.dev/v1/namespaces/shogo-test/services/published-p1')
      expect(patches[0].init.headers['Content-Type']).toBe('application/merge-patch+json')
      const body = JSON.parse(String(patches[0].init.body))
      expect(body.spec.template.metadata.annotations['shogo.io/deploy-timestamp']).toBeTruthy()
      expect(capture.some((c) => c.method === 'replaceNamespacedCustomObject')).toBe(false)
    } finally {
      globalThis.fetch = (async (input?: any) => nextFetch(input) as any) as any
    }
  })

  test('published domain and revision helpers issue expected Kubernetes mutations', async () => {
    process.env.PUBLISH_DOMAIN = 'apps.example'
    let patchUrl = ''
    globalThis.fetch = (async (input: any) => {
      patchUrl = typeof input === 'string' ? input : input.url
      return new Response('{}', { status: 200 }) as any
    }) as any
    const mgr = new KnativeProjectManager()

    try {
      await mgr.createPublishedDomainMapping('my-app', 'p1')
      expect(capture.find((c) => c.method === 'createNamespacedCustomObject')!.args[0].body.metadata.name).toBe('my-app.apps.example')

      await mgr.forcePublishedRevision('p1')
      expect(patchUrl).toContain('/services/published-p1')

      await mgr.deletePublishedDomainMapping('my-app')
      await mgr.deletePublishedService('p1')
      expect(capture.filter((c) => c.method === 'deleteNamespacedCustomObject').length).toBeGreaterThanOrEqual(2)
    } finally {
      delete process.env.PUBLISH_DOMAIN
      globalThis.fetch = (async (input?: any) => nextFetch(input) as any) as any
    }
  })
})

// =========================================================================
// healthCheck
// =========================================================================

describe('healthCheck', () => {
  test('returns true when /ready responds 200', async () => {
    globalThis.fetch = (async () => new Response('ok', { status: 200 }) as any) as any
    const mgr = new KnativeProjectManager()
    expect(await mgr.healthCheck('p1')).toBe(true)
    globalThis.fetch = (async (input?: any) => nextFetch(input) as any) as any
  })

  test('returns false on network error', async () => {
    globalThis.fetch = (async () => { throw new Error('net fail') }) as any
    const mgr = new KnativeProjectManager()
    expect(await mgr.healthCheck('p1')).toBe(false)
    globalThis.fetch = (async (input?: any) => nextFetch(input) as any) as any
  })
})

// =========================================================================
// mergePatch / jsonPatch helpers
// =========================================================================

describe('mergePatch / jsonPatch helpers', () => {
  test('mergePatchKnativeService PATCHes with application/merge-patch+json', async () => {
    let lastInit: any = null
    globalThis.fetch = (async (_input: any, init: any) => {
      lastInit = init
      return new Response('{}', { status: 200 }) as any
    }) as any
    await mergePatchKnativeService('shogo-test', 'project-p1', { spec: { x: 1 } })
    expect(lastInit.headers['Content-Type']).toBe('application/merge-patch+json')
    globalThis.fetch = (async (input?: any) => nextFetch(input) as any) as any
  })

  test('jsonPatchKnativeService PATCHes with application/json-patch+json', async () => {
    let lastInit: any = null
    globalThis.fetch = (async (_input: any, init: any) => {
      lastInit = init
      return new Response('{}', { status: 200 }) as any
    }) as any
    await jsonPatchKnativeService('shogo-test', 'project-p1', [{ op: 'add', path: '/x', value: 1 }])
    expect(lastInit.headers['Content-Type']).toBe('application/json-patch+json')
    globalThis.fetch = (async (input?: any) => nextFetch(input) as any) as any
  })
})

// ---------------------------------------------------------------------------
// createProject + _doCreateProject + waitForReady + deletePVCsForProject
//
// Closes the largest remaining uncov ranges in knative-project-manager.ts:
//   L625-L737  createProject + _doCreateProject
//   L825-L873  waitForReady + healthCheck-in-loop
//   L948-L1017 deletePVCsForProject branches
// ---------------------------------------------------------------------------

describe('createProject (happy + 409 race + dedup)', () => {
  beforeEach(() => {
    customGetResponse = null
    customGetError = { code: 404, response: { statusCode: 404 } }
    createConflict = false
    projectKnativeServiceName = null
    capture.length = 0
    projectUpdateCalls.length = 0
    executeRawCalls.length = 0
    warmPoolMock = {
      getWarmPodForProject: async () => null,
      claimWarmPodForProject: async () => null,
      getMappingForProject: async () => null,
    }
  })

  test('happy path: creates PVC + KSvc + DomainMapping + updates DB', async () => {
    const mgr = new KnativeProjectManager()
    nextFetch = () => new Response('{}', { status: 200 })
    const url = await mgr.createProject('p-happy')
    expect(typeof url).toBe('string')
    // KSvc create was issued
    const createKsvc = capture.find(c => c.method === 'createNamespacedCustomObject')
    expect(createKsvc).toBeDefined()
    // DB save happened
    expect(projectUpdateCalls.some(u => u.where?.id === 'p-happy')).toBe(true)
  })

  test('409 race condition is swallowed (returns URL anyway)', async () => {
    const mgr = new KnativeProjectManager()
    createConflict = true
    nextFetch = () => new Response('{}', { status: 200 })
    const url = await mgr.createProject('p-race')
    expect(typeof url).toBe('string')
  })

  test('skips creation when status.exists is already true', async () => {
    const mgr = new KnativeProjectManager()
    customGetError = null
    customGetResponse = {
      metadata: { creationTimestamp: '2026-01-01T00:00:00Z', generation: 1 },
      status: {
        url: 'http://svc.local',
        actualReplicas: 1,
        conditions: [{ type: 'Ready', status: 'True', message: 'ok' }],
        observedGeneration: 1,
      },
    }
    const url = await mgr.createProject('p-exists')
    expect(typeof url).toBe('string')
    // No createNamespacedCustomObject for the ksvc (already existed)
    const createKsvc = capture.find(c => c.method === 'createNamespacedCustomObject')
    expect(createKsvc).toBeUndefined()
  })

  test('deduplicates concurrent calls (second join existing promise)', async () => {
    const mgr = new KnativeProjectManager()
    nextFetch = () => new Response('{}', { status: 200 })
    const [a, b] = await Promise.all([
      mgr.createProject('p-dedup'),
      mgr.createProject('p-dedup'),
    ])
    expect(a).toBe(b)
    // Both calls resolve to same URL because second joined the pending promise
  })
})

describe('waitForReady', () => {
  beforeEach(() => {
    capture.length = 0
  })

  test('returns when status is ready + healthCheck passes', async () => {
    const mgr = new KnativeProjectManager()
    customGetError = null
    customGetResponse = {
      metadata: { creationTimestamp: '2026-01-01T00:00:00Z', generation: 1 },
      status: {
        url: 'http://svc.local',
        actualReplicas: 1,
        conditions: [{ type: 'Ready', status: 'True', message: 'ok' }],
        observedGeneration: 1,
      },
    }
    nextFetch = () => new Response('{}', { status: 200 })
    await mgr.waitForReady('p-r', 5000)
  })

  test('throws after timeout', async () => {
    const mgr = new KnativeProjectManager()
    customGetError = { code: 404, response: { statusCode: 404 } } // never ready
    await expect(mgr.waitForReady('p-timeout', 100)).rejects.toThrow(/did not become ready/)
  })
})

// Published-service wake helpers back the public /api/published/:sub/wake
// endpoint: they probe published-{id}/ready (NOT the project's preview service),
// which both reports readiness and nudges the Knative activator from zero.
describe('healthCheckPublished + waitForPublishedReady', () => {
  beforeEach(() => {
    capture.length = 0
  })

  test('publishedServiceUrl targets the published-{id} service', () => {
    const mgr = new KnativeProjectManager()
    expect(mgr.publishedServiceUrl('p-pub')).toContain('published-p-pub')
  })

  test('healthCheckPublished is true when the pod answers readiness as JSON', async () => {
    const mgr = new KnativeProjectManager()
    nextFetch = () =>
      new Response('{"ready":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    expect(await mgr.healthCheckPublished('p-pub')).toBe(true)
  })

  test('healthCheckPublished is false when /ready returns 503 (still cold)', async () => {
    const mgr = new KnativeProjectManager()
    nextFetch = () => new Response('{"ready":false}', { status: 503, headers: { 'content-type': 'application/json' } })
    expect(await mgr.healthCheckPublished('p-pub')).toBe(false)
  })

  test('a 200 that is the SPA document is not a ready API', async () => {
    // Measured on staging: a published app answers /ready with index.html and a
    // 200, so a status-only probe went green for a pod whose API was down.
    const mgr = new KnativeProjectManager()
    nextFetch = () =>
      new Response('<!DOCTYPE html><html></html>', {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      })
    expect(await mgr.healthCheckPublished('p-pub')).toBe(false)
  })

  test('healthCheckPublished accepts the generated server /health JSON', async () => {
    const mgr = new KnativeProjectManager()
    nextFetch = (input?: any) =>
      String(input).endsWith('/health')
        ? new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('<!DOCTYPE html>', { status: 200, headers: { 'content-type': 'text/html' } })
    expect(await mgr.healthCheckPublished('p-pub')).toBe(true)
  })

  test('healthCheckPublished accepts the runtime /ready JSON', async () => {
    const mgr = new KnativeProjectManager()
    nextFetch = (input?: any) =>
      String(input).endsWith('/ready')
        ? new Response('{"ready":true}', { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response('{}', { status: 404 })
    expect(await mgr.healthCheckPublished('p-pub')).toBe(true)
  })

  test('waitForPublishedReady resolves true once the pod answers', async () => {
    const mgr = new KnativeProjectManager()
    nextFetch = () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
    expect(await mgr.waitForPublishedReady('p-pub', 5000)).toBe(true)
  })

  test('waitForPublishedReady resolves false after timeout while cold', async () => {
    const mgr = new KnativeProjectManager()
    nextFetch = () => new Response('', { status: 503 })
    expect(await mgr.waitForPublishedReady('p-pub', 100)).toBe(false)
  })
})
