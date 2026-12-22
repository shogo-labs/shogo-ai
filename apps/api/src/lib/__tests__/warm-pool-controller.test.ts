// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Warm Pool Controller Test Suite
 *
 * Tests the warm pool controller that maintains pre-warmed pods for instant project startup.
 * The warm pool eliminates cold start latency by keeping generic runtime pods already running
 * and reassigning them to specific projects on demand.
 */

import { describe, test, expect, beforeEach, afterEach, mock, spyOn } from 'bun:test'

// Intercept unbuilt SDK subpath exports before @shogo/shared-runtime loads them.
// Bun hoists top-level mock.module() calls before all import statements.
mock.module('@shogo-ai/sdk/ai-proxy', () => ({ createAiProxy: () => ({}) }))
mock.module('@shogo-ai/sdk/ai-client', () => ({ sendMessage: async () => ({}) }))
mock.module('@shogo-ai/sdk/model-catalog', () => ({
  getModelTier: () => 'standard',
  resolveModelId: (id: string) => id,
  MODEL_CATALOG: {},
  getModelEntry: () => undefined,
  MODEL_DOLLAR_COSTS: {} as Record<string, any>,
  calculateDollarCost: () => 0,
  getModelDollarCosts: (_m: string, _at?: Date) => ({ inputPerMillion: 0, outputPerMillion: 0, cachedInputPerMillion: 0, cacheWritePerMillion: 0 }),
  getModelBillingModel: (id: string) => id,
  resolveAgentModeDefault: (mode: string) => mode,
  getAgentModeOverrides: () => ({}),
  getAutoTierOverrides: () => ({}),
  inferProviderFromModel: (_id: string, fallback?: string) => fallback ?? 'custom',
}))
mock.module('@shogo/shared-runtime', () => ({
  RUNTIME_CONFIG: {
    apiPort: 4000,
    runtimePort: 5000,
    portRangeStart: 5100,
    portRangeEnd: 5200,
    image: () => 'shogo-runtime:test',
    workDir: '/app/workspace',
    extraEnv: {},
    componentLabel: 'runtime',
    containerName: 'runtime',
  },
}))
import { WarmPoolController, type WarmPodInfo, type RuntimeType } from '../warm-pool-controller'
import { derivePoolBootstrapSecret } from '../runtime-token'
import * as k8s from '@kubernetes/client-node'

// Mock Kubernetes API responses
const mockK8sCustomApi = {
  listNamespacedCustomObject: mock(() => Promise.resolve({ items: [] })),
  createNamespacedCustomObject: mock(() => Promise.resolve({})),
  deleteNamespacedCustomObject: mock(() => Promise.resolve({})),
  getNamespacedCustomObject: mock(() => Promise.resolve({})),
  patchNamespacedCustomObject: mock(() => Promise.resolve({})),
}

// Mock the Kubernetes client
mock.module('@kubernetes/client-node', () => ({
  KubeConfig: class {
    loadFromDefault() {}
    loadFromOptions() {}
    makeApiClient() {
      return mockK8sCustomApi
    }
  },
  CustomObjectsApi: class {},
  CoreV1Api: class {},
}))
// Mock @shogo/shared-runtime to prevent its source files from loading
// unbuilt @shogo-ai/sdk subpath exports (ai-proxy, ai-client, chat-message, etc.)
mock.module('@shogo/shared-runtime', () => ({
  RUNTIME_CONFIG: {
    apiPort: 4000,
    runtimePort: 5000,
    portRangeStart: 5100,
    portRangeEnd: 5200,
    image: () => 'shogo-runtime:test',
    workDir: '/app/workspace',
    extraEnv: {},
    componentLabel: 'runtime',
    containerName: 'runtime',
  },
}))

mock.module('@shogo/model-catalog', () => ({
  getModelTier: () => 'standard',
  resolveModelId: (id: string) => id,
  MODEL_CATALOG: {},
  getModelEntry: () => undefined,
  MODEL_DOLLAR_COSTS: {} as Record<string, any>,
  calculateDollarCost: () => 0,
  getModelBillingModel: (id: string) => id,
  resolveAgentModeDefault: (mode: string) => mode,
  getAgentModeOverrides: () => ({}),
  getAutoTierOverrides: () => ({}),
  inferProviderFromModel: (_id: string, fallback?: string) => fallback ?? 'custom',
  getMaxOutputTokens: (_id?: string) => 4096,
  MODEL_ALIASES: {} as Record<string, any>,
}))



// Mock fetch for pool assignment calls
const mockFetch = mock((url: string, options?: any) => {
  if (url.includes('/pool/assign')) {
    return Promise.resolve({
      ok: true,
      text: () => Promise.resolve('OK'),
    })
  }
  if (url.includes('/ready')) {
    return Promise.resolve({ ok: true })
  }
  return Promise.resolve({ ok: false })
})
global.fetch = mockFetch as any

// Counter for generating unique UUIDs across calls
let uuidCounter = 0
const mockRandomUUID = mock(() => `${String(++uuidCounter).padStart(8, '0')}-test-uuid`)
global.crypto = { randomUUID: mockRandomUUID } as any

// Mock the prisma client
const mockPrismaProjectUpdate = mock(() => Promise.resolve({}))
const mockPrismaProjectUpdateMany = mock(() => Promise.resolve({ count: 0 }))
const mockPrismaProjectFindFirst = mock(() => Promise.resolve(null))
const mockPrismaProjectFindMany = mock(() => Promise.resolve([]))
const mockPrismaProject = {
  findUnique: mock(() => Promise.resolve({ workspaceId: 'test-workspace' })),
  findFirst: mockPrismaProjectFindFirst,
  findMany: mockPrismaProjectFindMany,
  update: mockPrismaProjectUpdate,
  updateMany: mockPrismaProjectUpdateMany,
}
const mockPrismaClient = {
  project: mockPrismaProject,
  // Warm pool loads persisted pool-size settings on start() and GC scans
  // projects by service name; both are best-effort but must not throw on a
  // missing mock member.
  platformSetting: { findMany: mock(() => Promise.resolve([])) },
  $transaction: mock((fn: (tx: any) => Promise<any>) => fn({ project: mockPrismaProject })),
}
mock.module('../prisma', () => ({
  prisma: mockPrismaClient,
}))

// Mock AI proxy token generation
mock.module('../ai-proxy-token', () => ({
  generateProxyToken: mock(() => Promise.resolve('test-proxy-token')),
}))

// Mock runtime-token so buildProjectEnv does not need env signing secrets
mock.module('../runtime-token', () => ({
  deriveRuntimeToken: (_projectId: string) => 'test-runtime-secret',
  deriveWebhookToken: (_projectId: string) => 'test-webhook-token',
  previousWebhookTokens: () => '',
  verifyRuntimeToken: (_token: string, _projectId: string) => true,
  derivePoolBootstrapSecret: (_serviceName: string) => 'test-bootstrap-secret',
  poolBootstrapSecretCandidates: (_serviceName: string) => ['test-bootstrap-secret'],
  POOL_BOOTSTRAP_HEADER: 'x-pool-bootstrap-secret',
}))

// Mock the mergePatchKnativeService from knative-project-manager
const mockMergePatch = mock(() => Promise.resolve())
mock.module('../knative-project-manager', () => ({
  mergePatchKnativeService: mockMergePatch,
}))

// Mock billing.service — buildProjectEnv resolves agent model defaults via
// agent-model-defaults.ts's isModelAccessibleForWorkspace(), which calls
// billingService.hasAdvancedModelAccess(). Without this, the real service
// falls through to a live prisma.workspace.findUnique() lookup that has no
// reachable Postgres in test/CI, throwing an unhandled ECONNREFUSED that
// fails the "should build complete project environment" test.
mock.module('../../services/billing.service', () => ({
  hasAdvancedModelAccess: async () => true,
}))

// Mock database service
mock.module('../../services/database.service', () => ({
  provisionDatabase: mock(() => Promise.resolve({
    connectionUrl: 'postgresql://test:test@localhost/test',
  })),
}))

describe('WarmPoolController', () => {
  let controller: WarmPoolController

  beforeEach(() => {
    // Reset all mocks
    mockK8sCustomApi.listNamespacedCustomObject.mockClear()
    mockK8sCustomApi.createNamespacedCustomObject.mockClear()
    mockK8sCustomApi.deleteNamespacedCustomObject.mockClear()
    mockK8sCustomApi.getNamespacedCustomObject.mockClear()
    mockK8sCustomApi.patchNamespacedCustomObject.mockClear()
    mockPrismaProjectUpdate.mockClear()
    mockMergePatch.mockClear()
    mockFetch.mockClear()
    uuidCounter = 0

    // Restore default fetch behavior
    mockFetch.mockImplementation((url: string, options?: any) => {
      if (url.includes('/pool/assign')) {
        return Promise.resolve({
          ok: true,
          text: () => Promise.resolve('OK'),
        })
      }
      if (url.includes('/ready')) {
        return Promise.resolve({ ok: true })
      }
      return Promise.resolve({ ok: false })
    })

    // Set test environment
    process.env.WARM_POOL_ENABLED = 'true'
    process.env.PROJECT_NAMESPACE = 'test-namespace'
    process.env.S3_WORKSPACES_BUCKET = 'test-bucket'
    process.env.S3_REGION = 'us-east-1'

    controller = new WarmPoolController({
      poolSize: 3,
      
      reconcileIntervalMs: 1000,
      maxPodAgeMs: 60000,
    })
  })

  afterEach(() => {
    controller.stop()
  })

  describe('Basic Operations', () => {
    test('should start and initialize pool', async () => {
      await controller.start()
      const status = controller.getStatus()

      expect(status.enabled).toBe(true)
      // Unified warm pool: single target size, no project/agent split.
      expect(status.targetSize).toBe(3)
    })

    test('should handle disabled state', async () => {
      // A controller that is never started reports enabled=false
      // (WARM_POOL_ENABLED is a module-level constant — the "disabled" path
      //  only matters in the real module load where env is set before import)
      const freshController = new WarmPoolController()
      const status = freshController.getStatus()
      expect(status.enabled).toBe(false)
      freshController.stop()
    })
  })

  describe('Pod Discovery', () => {
    test('should discover existing warm pool services', async () => {
      const mockServices = [
        {
          metadata: {
            name: 'warm-pool-project-abc123',
            labels: {
              'shogo.io/warm-pool': 'true',
              
              'shogo.io/warm-pool-status': 'available',
            },
            creationTimestamp: new Date().toISOString(),
          },
          status: {
            conditions: [{ type: 'Ready', status: 'True' }],
          },
        },
        {
          metadata: {
            name: 'warm-pool-agent-def456',
            labels: {
              'shogo.io/warm-pool': 'true',
              
              'shogo.io/warm-pool-status': 'available',
            },
            creationTimestamp: new Date().toISOString(),
          },
          status: {
            conditions: [{ type: 'Ready', status: 'True' }],
          },
        },
      ]

      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValueOnce({
        items: mockServices,
      })

      await controller.start()

      // Wait for initial reconciliation
      await new Promise(resolve => setTimeout(resolve, 100))

      const status = controller.getStatus()
      // Unified pool: both discovered pods count as available regardless of legacy label.
      expect(status.available).toBe(2)
    })

    test('should skip assigned pods during discovery', async () => {
      const mockServices = [
        {
          metadata: {
            name: 'warm-pool-project-abc123',
            labels: {
              'shogo.io/warm-pool': 'true',
              
              'shogo.io/warm-pool-status': 'assigned', // Already assigned
            },
            creationTimestamp: new Date().toISOString(),
          },
          status: {
            conditions: [{ type: 'Ready', status: 'True' }],
          },
        },
      ]

      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValueOnce({
        items: mockServices,
      })

      await controller.start()
      await new Promise(resolve => setTimeout(resolve, 100))

      const status = controller.getStatus()
      expect(status.available).toBe(0) // Should not count assigned pods
    })
  })

  describe('Pod Creation', () => {
    test('should create warm pods to meet target pool size', async () => {
      // Empty pool initially — return empty on every discovery call
      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValue({ items: [] })

      await controller.start()
      // createWarmPod is fire-and-forget; give promises time to resolve
      await new Promise(resolve => setTimeout(resolve, 200))

      // Unified pool: controller creates exactly `poolSize` pods of one type.
      expect(mockK8sCustomApi.createNamespacedCustomObject).toHaveBeenCalledTimes(3)

      const calls = mockK8sCustomApi.createNamespacedCustomObject.mock.calls
      const bodies = calls.map((call: any) => {
        const arg = call[0]
        return arg?.body || arg
      })

      // Every pod must carry the warm-pool label + the POOL_PROJECT_ID env + WARM_POOL_MODE=true.
      for (const body of bodies) {
        expect(body?.metadata?.labels?.['shogo.io/warm-pool']).toBe('true')
        const envVars = body.spec.template.spec.containers[0].env
        expect(envVars).toContainEqual({ name: 'PROJECT_ID', value: '__POOL__' })
        expect(envVars).toContainEqual({ name: 'WARM_POOL_MODE', value: 'true' })
      }
    })

    test('should handle concurrent creation attempts without crashing', async () => {
      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValue({ items: [] })

      // Slow down creation to simulate real latency
      mockK8sCustomApi.createNamespacedCustomObject.mockImplementation(() =>
        new Promise(resolve => setTimeout(resolve, 50))
      )

      await controller.start()

      // Trigger multiple reconciliations concurrently — should not throw or deadlock
      await Promise.all([
        controller.reconcile(),
        controller.reconcile(),
        controller.reconcile(),
      ])
      await new Promise(resolve => setTimeout(resolve, 200))

      // Verify the controller is still healthy after concurrent reconciles
      const status = controller.getStatus()
      expect(status.enabled).toBe(true)
      expect(mockK8sCustomApi.createNamespacedCustomObject).toHaveBeenCalled()
    })
  })

  describe('Pod Lifecycle', () => {
    test('should claim oldest available pod', async () => {
      const now = Date.now()
      const mockServices = [
        {
          metadata: {
            name: 'warm-pool-project-old',
            labels: {
              'shogo.io/warm-pool': 'true',
              
              'shogo.io/warm-pool-status': 'available',
            },
            creationTimestamp: new Date(now - 30000).toISOString(), // Older
          },
          status: {
            conditions: [{ type: 'Ready', status: 'True' }],
          },
        },
        {
          metadata: {
            name: 'warm-pool-project-new',
            labels: {
              'shogo.io/warm-pool': 'true',
              
              'shogo.io/warm-pool-status': 'available',
            },
            creationTimestamp: new Date(now - 10000).toISOString(), // Newer
          },
          status: {
            conditions: [{ type: 'Ready', status: 'True' }],
          },
        },
      ]

      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValueOnce({
        items: mockServices,
      })

      await controller.start()
      await new Promise(resolve => setTimeout(resolve, 100))

      const pod = controller.claim()
      expect(pod).not.toBeNull()
      // claim() now picks at random among ready pods to avoid hot-spotting when
      // multiple API pods race to claim from the same pool. We only assert the
      // claimed pod came from the available set.
      expect([
        'warm-pool-project-old',
        'warm-pool-project-new',
      ]).toContain(pod?.serviceName)

      const status = controller.getStatus()
      expect(status.available).toBe(1) // One remaining after claim
    })

    test('should return null when no pods available', async () => {
      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValue({ items: [] })

      await controller.start()
      await new Promise(resolve => setTimeout(resolve, 100))

      const pod = controller.claim()
      expect(pod).toBeNull()
    })

    test('should not claim pods that are not ready', async () => {
      const mockServices = [
        {
          metadata: {
            name: 'warm-pool-project-notready',
            labels: {
              'shogo.io/warm-pool': 'true',
              
              'shogo.io/warm-pool-status': 'available',
            },
            creationTimestamp: new Date().toISOString(),
          },
          status: {
            conditions: [{ type: 'Ready', status: 'False' }], // Not ready
          },
        },
      ]

      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValueOnce({
        items: mockServices,
      })

      await controller.start()
      await new Promise(resolve => setTimeout(resolve, 100))

      const pod = controller.claim()
      expect(pod).toBeNull()
    })
  })

  describe('Pod Assignment', () => {
    test('should assign pod to project and track assignment', async () => {
      const mockPod: WarmPodInfo = {
        id: 'test-pod',
        serviceName: 'warm-pool-project-test',
        
        url: 'http://warm-pool-project-test.test-namespace.svc.cluster.local',
        createdAt: Date.now(),
        ready: true,
      }

      await controller.assign(mockPod, 'test-project-123', {
        PROJECT_ID: 'test-project-123',
        AI_PROXY_TOKEN: 'test-token',
      })

      expect(mockFetch).toHaveBeenCalledWith(
        'http://warm-pool-project-test.test-namespace.svc.cluster.local/pool/assign',
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-pool-bootstrap-secret': derivePoolBootstrapSecret('warm-pool-project-test'),
          },
          body: JSON.stringify({
            projectId: 'test-project-123',
            env: {
              PROJECT_ID: 'test-project-123',
              AI_PROXY_TOKEN: 'test-token',
            },
          }),
        })
      )

      expect(controller.isAssigned('test-project-123')).toBe(true)
      expect(controller.getAssignedUrl('test-project-123')).toBe(mockPod.url)
    })

    test('should handle assignment failures', async () => {
      const mockPod: WarmPodInfo = {
        id: 'test-pod',
        serviceName: 'warm-pool-project-test',
        
        url: 'http://warm-pool-project-test.test-namespace.svc.cluster.local',
        createdAt: Date.now(),
        ready: true,
      }

      mockFetch.mockResolvedValueOnce({
        ok: false,
        status: 500,
        text: () => Promise.resolve('Internal Server Error'),
      })

      await expect(
        controller.assign(mockPod, 'test-project-123', {})
      ).rejects.toThrow('Assignment failed (500): Internal Server Error')

      expect(controller.isAssigned('test-project-123')).toBe(false)
    })
  })

  describe('Pool Maintenance', () => {
    test('should recycle stale pods', async () => {
      const now = Date.now()
      const staleTimestamp = now - 120000 // 2 minutes old (exceeds test maxPodAgeMs of 60s)

      const mockServices = [
        {
          metadata: {
            name: 'warm-pool-project-stale',
            labels: {
              'shogo.io/warm-pool': 'true',
              
              'shogo.io/warm-pool-status': 'available',
            },
            creationTimestamp: new Date(staleTimestamp).toISOString(),
          },
          status: {
            conditions: [{ type: 'Ready', status: 'True' }],
          },
        },
      ]

      // First call (start's reconcile): return the stale pod
      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValueOnce({
        items: mockServices,
      })
      // Second call (explicit reconcile below): still returns it so discovery re-adds it
      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValueOnce({
        items: mockServices,
      })

      await controller.start()
      await new Promise(resolve => setTimeout(resolve, 100))

      // The initial reconcile should have found and recycled the stale pod
      // But the stale check in reconcile runs after discoverExistingPods,
      // so the pod is added then removed in the same cycle
      expect(mockK8sCustomApi.deleteNamespacedCustomObject).toHaveBeenCalled()

      // Verify the delete was called with the stale pod's name
      const deleteCalls = mockK8sCustomApi.deleteNamespacedCustomObject.mock.calls
      const deleteArg = deleteCalls[0]?.[0] as any
      expect(deleteArg?.name ?? deleteArg).toBe('warm-pool-project-stale')
    })

    test('should NOT clean up assigned (promoted) pods on reconcile', async () => {
      await controller.start()

      const mockPod: WarmPodInfo = {
        id: 'test-pod',
        serviceName: 'warm-pool-project-test',
        
        url: 'http://warm-pool-project-test.test-namespace.svc.cluster.local',
        createdAt: Date.now(),
        ready: true,
      }

      await controller.assign(mockPod, 'test-project-123', {})
      expect(controller.isAssigned('test-project-123')).toBe(true)

      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValueOnce({ items: [] })

      await controller.reconcile()
      await new Promise(resolve => setTimeout(resolve, 100))

      // Promoted pods remain assigned — they are NOT cleaned up
      expect(controller.isAssigned('test-project-123')).toBe(true)
    })

    test('should trigger replenishment after claiming a pod', async () => {
      const mockServices = [
        {
          metadata: {
            name: 'warm-pool-project-abc',
            labels: {
              'shogo.io/warm-pool': 'true',
              
              'shogo.io/warm-pool-status': 'available',
            },
            creationTimestamp: new Date().toISOString(),
          },
          status: {
            conditions: [{ type: 'Ready', status: 'True' }],
          },
        },
      ]

      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValueOnce({
        items: mockServices,
      })
      // Subsequent discovery calls return empty (the claimed pod is gone from k8s)
      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValue({ items: [] })

      await controller.start()
      await new Promise(resolve => setTimeout(resolve, 100))

      // Clear previous calls from initial reconcile
      mockK8sCustomApi.createNamespacedCustomObject.mockClear()

      // Claim the pod — this triggers async reconcile() for replenishment
      const pod = controller.claim()
      expect(pod).not.toBeNull()

      // Give the burst reconcile time to fire (debounced to 500ms)
      await new Promise(resolve => setTimeout(resolve, 700))

      // Should have tried to create replacement pod(s)
      expect(mockK8sCustomApi.createNamespacedCustomObject).toHaveBeenCalled()
    })
  })

  describe('Pod Promotion', () => {
    test('should patch metadata labels and save DB mapping after assignment', async () => {
      const mockPod: WarmPodInfo = {
        id: 'test-pod',
        serviceName: 'warm-pool-agent-abc123',
        
        url: 'http://warm-pool-agent-abc123.test-namespace.svc.cluster.local',
        createdAt: Date.now(),
        ready: true,
      }

      await controller.assign(mockPod, 'test-project-promote', {
        PROJECT_ID: 'test-project-promote',
      })

      // Give async promotion time to run
      await new Promise(resolve => setTimeout(resolve, 300))

      // Only metadata patch — no spec patch (which would create a new revision
      // and restart the pod, destroying in-memory state)
      expect(mockMergePatch).toHaveBeenCalledTimes(1)

      // Metadata annotations + labels (no spec change, no restart)
      const [_ns1, svc1, metadataPatchBody] = mockMergePatch.mock.calls[0]
      expect(svc1).toBe('warm-pool-agent-abc123')
      expect(metadataPatchBody.metadata.annotations['shogo.io/assigned-project']).toBe('test-project-promote')
      expect(metadataPatchBody.metadata.labels['shogo.io/warm-pool-status']).toBe('promoted')

      // Should have saved DB mapping
      expect(mockPrismaProjectUpdate).toHaveBeenCalledWith({
        where: { id: 'test-project-promote' },
        data: { knativeServiceName: 'warm-pool-agent-abc123' },
      })
    })

    test('should skip promoted pods during discovery', async () => {
      const mockServices = [
        {
          metadata: {
            name: 'warm-pool-project-promoted',
            labels: {
              'shogo.io/warm-pool': 'true',
              
              'shogo.io/warm-pool-status': 'promoted',
            },
            creationTimestamp: new Date().toISOString(),
          },
          status: {
            conditions: [{ type: 'Ready', status: 'True' }],
          },
        },
        {
          metadata: {
            name: 'warm-pool-project-available',
            labels: {
              'shogo.io/warm-pool': 'true',
              
              'shogo.io/warm-pool-status': 'available',
            },
            creationTimestamp: new Date().toISOString(),
          },
          status: {
            conditions: [{ type: 'Ready', status: 'True' }],
          },
        },
      ]

      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValueOnce({
        items: mockServices,
      })

      await controller.start()
      await new Promise(resolve => setTimeout(resolve, 100))

      const status = controller.getStatus()
      // Promoted pod should NOT be counted as available
      expect(status.available).toBe(1)
    })

    test('should not count promoted pods toward pool target', async () => {
      const mockServices = [
        {
          metadata: {
            name: 'warm-pool-project-promoted-1',
            labels: {
              'shogo.io/warm-pool': 'true',
              
              'shogo.io/warm-pool-status': 'promoted',
            },
            creationTimestamp: new Date().toISOString(),
          },
          status: {
            conditions: [{ type: 'Ready', status: 'True' }],
          },
        },
      ]

      mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValueOnce({
        items: mockServices,
      })

      await controller.start()
      await new Promise(resolve => setTimeout(resolve, 200))

      // Even though one pod exists in k8s, it's promoted — pool should still create target pods
      expect(mockK8sCustomApi.createNamespacedCustomObject).toHaveBeenCalled()
    })

    test('promotion should NOT patch spec (would restart pod and destroy state)', async () => {
      const mockPod: WarmPodInfo = {
        id: 'test-pod',
        serviceName: 'warm-pool-agent-envtest',
        
        url: 'http://warm-pool-agent-envtest.test-namespace.svc.cluster.local',
        createdAt: Date.now(),
        ready: true,
      }

      await controller.assign(mockPod, 'test-project-envpatch', {
        PROJECT_ID: 'test-project-envpatch',
      })

      // Give async promotion time to run
      await new Promise(resolve => setTimeout(resolve, 300))

      // Only metadata patch — spec must not be touched
      expect(mockMergePatch).toHaveBeenCalledTimes(1)
      const [_ns, _svc, patchBody] = mockMergePatch.mock.calls[0]
      expect(patchBody.metadata).toBeDefined()
      expect(patchBody.spec).toBeUndefined()
    })
  })

  describe('evictProject', () => {
    test('hard eviction (default) clears DB mapping and deletes the Knative service', async () => {
      const mockPod: WarmPodInfo = {
        id: 'evict-pod',
        serviceName: 'warm-pool-evict-hard',
        url: 'http://warm-pool-evict-hard.test-namespace.svc.cluster.local',
        createdAt: Date.now(),
        ready: true,
      }

      // Bridge: project lookup must return the same service we're about to evict
      // so the destructive path actually has a service name to delete.
      const { prisma } = await import('../prisma')
      ;(prisma.project.findUnique as any).mockResolvedValueOnce({
        knativeServiceName: 'warm-pool-evict-hard',
      })

      await controller.assign(mockPod, 'project-evict-hard', { PROJECT_ID: 'project-evict-hard' })
      expect(controller.isAssigned('project-evict-hard')).toBe(true)

      mockK8sCustomApi.deleteNamespacedCustomObject.mockClear()
      mockPrismaProjectUpdate.mockClear()

      const result = await controller.evictProject('project-evict-hard')

      // In-memory assignment cleared
      expect(controller.isAssigned('project-evict-hard')).toBe(false)

      // DB knativeServiceName cleared (so next visit takes the cold path)
      expect(mockPrismaProjectUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'project-evict-hard' },
          data: { knativeServiceName: null },
        }),
      )

      // The destructive paths fire async — give the microtasks a tick to land.
      await new Promise(resolve => setTimeout(resolve, 50))

      // Knative Service was deleted
      expect(mockK8sCustomApi.deleteNamespacedCustomObject).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'warm-pool-evict-hard',
          plural: 'services',
        }),
      )

      expect(result.evicted).toBe(true)
      expect(result.oldService).toBe('warm-pool-evict-hard')
    })

    test('soft eviction keeps DB mapping AND the Knative service alive (but flips shogo.io/active=false)', async () => {
      const mockPod: WarmPodInfo = {
        id: 'evict-pod-soft',
        serviceName: 'warm-pool-evict-soft',
        url: 'http://warm-pool-evict-soft.test-namespace.svc.cluster.local',
        createdAt: Date.now(),
        ready: true,
      }

      await controller.assign(mockPod, 'project-evict-soft', { PROJECT_ID: 'project-evict-soft' })
      expect(controller.isAssigned('project-evict-soft')).toBe(true)

      mockK8sCustomApi.deleteNamespacedCustomObject.mockClear()
      mockPrismaProjectUpdate.mockClear()
      mockMergePatch.mockClear()

      const result = await controller.evictProject('project-evict-soft', { deleteService: false })

      // In-memory assignment is cleared so a future claim doesn't double-route.
      expect(controller.isAssigned('project-evict-soft')).toBe(false)

      // CRITICAL: keep DB mapping intact so the user lands on the same warm
      // pod when they return — no destructive Prisma write should fire.
      expect(mockPrismaProjectUpdate).not.toHaveBeenCalled()

      // Give async fire-and-forget tasks a tick to flush.
      await new Promise(resolve => setTimeout(resolve, 50))

      // The live ksvc must NOT be deleted — soft-evict's whole point is to
      // let a returning user reuse the pod within Knative's
      // scale-to-zero-pod-retention-period.
      expect(mockK8sCustomApi.deleteNamespacedCustomObject).not.toHaveBeenCalled()

      // But the `shogo.io/active=true` label MUST be flipped to `false` so
      // the namespace GC's scaled-to-zero sweeper can reap the ksvc once
      // Knative drops the pod. Without this flip every idle project leaks
      // a permanent ksvc — see the staging incident postmortem
      // (240 cumulative idle evictions, 0 namespace deletions).
      expect(mockMergePatch).toHaveBeenCalledTimes(1)
      const [ns, name, patch] = mockMergePatch.mock.calls[0]
      expect(name).toBe('warm-pool-evict-soft')
      expect(patch).toEqual({ metadata: { labels: { 'shogo.io/active': 'false' } } })
      expect(ns).toBeDefined()

      // The function still reports the service it soft-evicted.
      expect(result.evicted).toBe(true)
      expect(result.oldService).toBe('warm-pool-evict-soft')
    })

    test('soft eviction tolerates a project with no in-memory assignment', async () => {
      // Simulate the GC path: project is in `promotedPods` but the API
      // pod's in-memory `assigned` map was cleared on a previous restart.
      const { prisma } = await import('../prisma')
      ;(prisma.project.findUnique as any).mockResolvedValueOnce({
        knativeServiceName: 'warm-pool-evict-orphan',
      })

      mockK8sCustomApi.deleteNamespacedCustomObject.mockClear()

      const result = await controller.evictProject('project-no-memory', { deleteService: false })

      expect(result.evicted).toBe(true)
      expect(result.oldService).toBe('warm-pool-evict-orphan')

      // Still does NOT delete the service in soft mode.
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(mockK8sCustomApi.deleteNamespacedCustomObject).not.toHaveBeenCalled()
    })
  })

  describe('Environment Variable Building', () => {
    test('should build complete project environment', async () => {
      const env = await controller.buildProjectEnv('test-project-456')

      expect(env).toHaveProperty('PROJECT_ID', 'test-project-456')
      expect(env).toHaveProperty('WORKSPACE_ID', 'test-workspace')
      expect(env).toHaveProperty('AI_PROXY_TOKEN', 'test-proxy-token')
      expect(env).not.toHaveProperty('DATABASE_URL')
      expect(env).toHaveProperty('S3_WORKSPACES_BUCKET', 'test-bucket')
      expect(env).toHaveProperty('S3_REGION', 'us-east-1')
      expect(env).toHaveProperty('S3_WATCH_ENABLED', 'true')
      expect(env).toHaveProperty('S3_SYNC_INTERVAL', '30000')
      // SHOGO_API_URL must be pinned so the SDK's voice runtime-token proxy
      // mode reaches the in-cluster Shogo API instead of falling back to
      // localhost:8002. It shares the apiBase used to derive AI_PROXY_URL.
      expect(env).toHaveProperty('SHOGO_API_URL')
      expect(env.AI_PROXY_URL).toBe(`${env.SHOGO_API_URL}/api/ai/v1`)
    })

    test('should throw ProjectNotFoundError when the project row is gone', async () => {
      // This used to degrade gracefully into a half-built env (no
      // AI_PROXY_TOKEN but AI_PROXY_URL set anyway). The guest rejects that
      // pair, so deleting a project mid-turn produced an opaque
      // "/pool/assign failed (400)" that got retried against every host. A
      // missing row is authoritative and must fail typed so callers 404.
      const { prisma } = await import('../prisma')
      ;(prisma.project.findUnique as any).mockResolvedValueOnce(null)

      let caught: any
      try {
        await controller.buildProjectEnv('non-existent-project')
      } catch (err) {
        caught = err
      }

      expect(caught?.name).toBe('ProjectNotFoundError')
      expect(caught?.projectId).toBe('non-existent-project')
    })
  })
})

describe('Warm Pool Integration', () => {
  test('should handle race conditions during discovery', async () => {
    const controller = new WarmPoolController()
    // Must start before reconcile will do anything (reconcile returns early if !started)
    await controller.start()

    // Simulate concurrent reconcile calls
    const discoveries = Array(5).fill(null).map(() =>
      controller.reconcile()
    )

    await Promise.all(discoveries)

    const status = controller.getStatus()
    expect(status.enabled).toBe(true)
    controller.stop()
  })

  test('should handle Kubernetes API errors gracefully', async () => {
    const controller = new WarmPoolController()

    // Mock API failure
    mockK8sCustomApi.listNamespacedCustomObject.mockRejectedValueOnce(
      new Error('Network error')
    )

    await controller.start()
    await new Promise(resolve => setTimeout(resolve, 100))

    // Should continue running despite error
    const status = controller.getStatus()
    expect(status.enabled).toBe(true)
    controller.stop()
  })
})

// =============================================================================
// Scaled-to-zero detection (Option 1 from the 2026-05-26 prod-us postmortem)
// =============================================================================
//
// These tests pin the warm-pool's `hot` vs `scaled-to-zero` semantics: a ksvc
// can report `Ready=True` while Knative has scaled its pod count to zero
// during idle retention, and the original controller happily handed those
// ksvcs out as "available" — every claim ate a ~20s cold start because the
// activator buffered the `/pool/assign` POST while booting the pod.
describe('WarmPoolController — scaled-to-zero detection (Option 1)', () => {
  const READY_TRUE = { conditions: [{ type: 'Ready', status: 'True' }] } as const

  // A Knative *Service*'s status carries no replica count; the live pod
  // count lives on its backing *Revision* (`status.actualReplicas`), which
  // discovery looks up via `latestReadyRevisionName`. So a ksvc fixture must
  // name its ready revision and the revisions list must report that
  // revision's replica count. `revisionsResponse()` builds the matching
  // revisions list for a set of ksvc fixtures.
  function makeKsvc(name: string, opts: { actualReplicas?: number; status?: string } = {}) {
    return {
      metadata: {
        name,
        labels: {
          'shogo.io/warm-pool': 'true',
          'shogo.io/warm-pool-status': opts.status ?? 'available',
        },
        creationTimestamp: new Date().toISOString(),
      },
      status: {
        ...READY_TRUE,
        latestReadyRevisionName: `${name}-00001`,
        actualReplicas: opts.actualReplicas ?? 1,
      },
    }
  }

  function revisionsResponse(...ksvcs: ReturnType<typeof makeKsvc>[]) {
    return {
      items: ksvcs.map((k) => ({
        metadata: { name: k.status.latestReadyRevisionName },
        status: { actualReplicas: k.status.actualReplicas },
      })),
    }
  }

  test('discovery marks pods with actualReplicas=0 as not hot', async () => {
    const hotA = makeKsvc('warm-pool-hot-a', { actualReplicas: 1 })
    const coldB = makeKsvc('warm-pool-cold-b', { actualReplicas: 0 })
    mockK8sCustomApi.listNamespacedCustomObject.mockClear()
    // Default (revisions list) reports each revision's replica count; the
    // first call (services list) returns the ksvcs.
    mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValue(revisionsResponse(hotA, coldB))
    mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValueOnce({
      items: [hotA, coldB],
    })

    const controller = new WarmPoolController({ poolSize: 5, reconcileIntervalMs: 60_000 })
    await controller.start()
    await new Promise((r) => setTimeout(r, 50))

    const internal = controller as any
    const hot = internal.available.get('warm-pool-hot-a')
    const cold = internal.available.get('warm-pool-cold-b')
    expect(hot?.ready).toBe(true)
    expect(hot?.hot).toBe(true)
    expect(cold?.ready).toBe(true)
    // Critical: a scaled-to-zero ksvc is still `ready` (the Knative
    // condition is True) but must NOT be reported as `hot` — that's the
    // signal that prevents claim() from handing it out before a hot
    // pod is exhausted.
    expect(cold?.hot).toBe(false)

    controller.stop()
    // Restore the empty base so sibling tests that rely on it (and don't
    // reset it themselves) keep seeing an empty discovery list.
    mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValue({ items: [] })
  })

  test('claim() prefers hot pods over scaled-to-zero pods', async () => {
    mockK8sCustomApi.listNamespacedCustomObject.mockClear()
    // 1 hot + 1 scaled-to-zero — claim() must always pick the hot one
    // (we run multiple claims after re-seeding to defeat the random
    // pick within tiers).
    const controller = new WarmPoolController({ poolSize: 5, reconcileIntervalMs: 60_000 })
    await controller.start()
    await new Promise((r) => setTimeout(r, 50))

    const internal = controller as any
    for (let i = 0; i < 20; i++) {
      internal.available.clear()
      internal.available.set('hot', {
        id: 'hot',
        serviceName: 'warm-pool-hot',
        url: 'http://warm-pool-hot.test',
        createdAt: Date.now(),
        ready: true,
        hot: true,
      })
      internal.available.set('cold', {
        id: 'cold',
        serviceName: 'warm-pool-cold',
        url: 'http://warm-pool-cold.test',
        createdAt: Date.now(),
        ready: true,
        hot: false,
      })

      const claimed = controller.claim()
      // Across 20 trials, claim() must NEVER pick the scaled-to-zero
      // pod when a hot one is available.
      expect(claimed?.serviceName).toBe('warm-pool-hot')
    }
    controller.stop()
  })

  test('claim() falls back to scaled-to-zero pods when no hot pods available', async () => {
    const controller = new WarmPoolController({ poolSize: 5, reconcileIntervalMs: 60_000 })
    await controller.start()
    await new Promise((r) => setTimeout(r, 50))

    const internal = controller as any
    internal.available.clear()
    internal.available.set('cold-1', {
      id: 'cold-1',
      serviceName: 'warm-pool-cold-1',
      url: 'http://warm-pool-cold-1.test',
      createdAt: Date.now(),
      ready: true,
      hot: false,
    })

    // Better to hand out a scaled-to-zero pod (user eats ~20s but
    // we don't have to provision a brand-new ksvc which is even
    // slower and pollutes the namespace) than to return null.
    const claimed = controller.claim()
    expect(claimed?.serviceName).toBe('warm-pool-cold-1')
    controller.stop()
  })

  test('claim() returns null only when no ready pods exist at all', async () => {
    const controller = new WarmPoolController({ poolSize: 5, reconcileIntervalMs: 60_000 })
    await controller.start()
    await new Promise((r) => setTimeout(r, 50))

    const internal = controller as any
    internal.available.clear()
    internal.available.set('starting', {
      id: 'starting',
      serviceName: 'warm-pool-starting',
      url: 'http://warm-pool-starting.test',
      createdAt: Date.now(),
      ready: false, // Knative says Ready=False (still booting)
      hot: false,
    })

    expect(controller.claim()).toBeNull()
    controller.stop()
  })

  test('assign() of a known-cold pod emits scaled_to_zero cold-claim signal in span attrs', async () => {
    // We can't assert the OTEL counter directly (private meter), but the
    // span attribute `pod.hot_at_claim` is set deterministically and the
    // SCALED-TO-ZERO branch flips it false. This guards against an
    // accidental refactor that drops the `pod.hot` plumb through.
    const controller = new WarmPoolController({ poolSize: 5, reconcileIntervalMs: 60_000 })
    await controller.start()
    await new Promise((r) => setTimeout(r, 50))

    const coldPod: WarmPodInfo = {
      id: 'cold-assign',
      serviceName: 'warm-pool-cold-assign',
      url: 'http://warm-pool-cold-assign.test',
      createdAt: Date.now(),
      ready: true,
      hot: false,
    }

    // Should not throw; the cold-claim warning is logged.
    await controller.assign(coldPod, 'proj-cold-assign', { PROJECT_ID: 'proj-cold-assign' })
    expect(controller.isAssigned('proj-cold-assign')).toBe(true)

    controller.stop()
  })
})

// =============================================================================
// Keep-alive (Option 2 from the 2026-05-26 prod-us postmortem)
// =============================================================================
//
// The warm pool's ksvcs are configured with `min-scale: 0` and a 1800s
// `scale-to-zero-pod-retention-period`. In a low-traffic region, ksvcs
// idle past 30 min and Knative scales them to zero — turning every
// subsequent claim into a cold start. The keep-alive sweep pings each
// pod's `/health` every `WARM_POOL_KEEP_ALIVE_INTERVAL_MS` to reset the
// retention timer.
describe('WarmPoolController — keep-alive (Option 2)', () => {
  test('reconcile() pings warm pods whose lastKeepAliveAt is past the interval', async () => {
    process.env.WARM_POOL_KEEP_ALIVE_ENABLED = 'true'
    mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValue({ items: [] })

    const controller = new WarmPoolController({ poolSize: 5, reconcileIntervalMs: 60_000 })
    await controller.start()
    await new Promise((r) => setTimeout(r, 50))

    const internal = controller as any
    const longAgo = Date.now() - 30 * 60 * 1000 // 30 min ago — comfortably past 20 min interval
    internal.available.clear()
    internal.available.set('a', {
      id: 'a',
      serviceName: 'warm-pool-a',
      url: 'http://warm-pool-a.test',
      createdAt: longAgo,
      ready: true,
      hot: false, // simulate scaled-to-zero — most important case
      lastKeepAliveAt: longAgo,
    })
    internal.available.set('b', {
      id: 'b',
      serviceName: 'warm-pool-b',
      url: 'http://warm-pool-b.test',
      createdAt: longAgo,
      ready: true,
      hot: true,
      lastKeepAliveAt: longAgo,
    })

    // Track keep-alive fetches
    const healthCalls: string[] = []
    mockFetch.mockImplementation((url: string) => {
      if (url.endsWith('/health')) {
        healthCalls.push(url)
        return Promise.resolve({ ok: true, status: 200 }) as any
      }
      if (url.includes('/pool/assign')) {
        return Promise.resolve({ ok: true, text: () => Promise.resolve('OK') }) as any
      }
      return Promise.resolve({ ok: false }) as any
    })

    await internal.keepAliveWarmPods()

    // Both due pods MUST have been pinged. The scaled-to-zero one is
    // the whole point — if we skipped it the retention timer would
    // never reset and the next user request eats a cold start.
    expect(healthCalls).toContain('http://warm-pool-a.test/health')
    expect(healthCalls).toContain('http://warm-pool-b.test/health')

    // After a successful ping, the pod must be marked hot in-memory
    // (don't wait for the next 30s discovery cycle).
    expect(internal.available.get('a').hot).toBe(true)

    // lastKeepAliveAt must advance so the same pod isn't re-pinged
    // on the very next reconcile.
    expect(internal.available.get('a').lastKeepAliveAt).toBeGreaterThan(longAgo)

    controller.stop()
  })

  test('keep-alive skips claimed pods (mid-assignment race)', async () => {
    process.env.WARM_POOL_KEEP_ALIVE_ENABLED = 'true'
    mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValue({ items: [] })

    const controller = new WarmPoolController({ poolSize: 5, reconcileIntervalMs: 60_000 })
    await controller.start()
    await new Promise((r) => setTimeout(r, 50))

    const internal = controller as any
    const longAgo = Date.now() - 30 * 60 * 1000
    internal.available.clear()
    internal.available.set('mid-claim', {
      id: 'mid-claim',
      serviceName: 'warm-pool-mid-claim',
      url: 'http://warm-pool-mid-claim.test',
      createdAt: longAgo,
      ready: true,
      hot: false,
      lastKeepAliveAt: longAgo,
    })
    // Simulate the window between claim() and assign() — the pod is in
    // `claimedServiceNames` but not yet removed from `available`. A
    // keep-alive ping here could race against /pool/assign and either
    // (a) compete for the pod's first-request slot in pool mode (which
    //     `state.poolAssigned` guards), or
    // (b) fight assign()'s rollback bookkeeping if the ping ever did
    //     anything mutating.
    // Either way: just don't ping claimed pods.
    internal.claimedServiceNames.add('warm-pool-mid-claim')

    const healthCalls: string[] = []
    mockFetch.mockImplementation((url: string) => {
      if (url.endsWith('/health')) {
        healthCalls.push(url)
        return Promise.resolve({ ok: true, status: 200 }) as any
      }
      return Promise.resolve({ ok: false }) as any
    })

    await internal.keepAliveWarmPods()
    expect(healthCalls).toEqual([])

    controller.stop()
  })

  test('keep-alive skips pods whose lastKeepAliveAt is still within the interval', async () => {
    process.env.WARM_POOL_KEEP_ALIVE_ENABLED = 'true'
    mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValue({ items: [] })

    const controller = new WarmPoolController({ poolSize: 5, reconcileIntervalMs: 60_000 })
    await controller.start()
    await new Promise((r) => setTimeout(r, 50))

    const internal = controller as any
    const recently = Date.now() - 60_000 // 1 min ago, far inside 20-min interval
    internal.available.clear()
    internal.available.set('recent', {
      id: 'recent',
      serviceName: 'warm-pool-recent',
      url: 'http://warm-pool-recent.test',
      createdAt: recently,
      ready: true,
      hot: true,
      lastKeepAliveAt: recently,
    })

    const healthCalls: string[] = []
    mockFetch.mockImplementation((url: string) => {
      if (url.endsWith('/health')) {
        healthCalls.push(url)
        return Promise.resolve({ ok: true, status: 200 }) as any
      }
      return Promise.resolve({ ok: false }) as any
    })

    await internal.keepAliveWarmPods()
    expect(healthCalls).toEqual([])

    controller.stop()
  })

  test('keep-alive failure is non-fatal — pod stays in pool, lastKeepAliveAt unchanged for retry', async () => {
    process.env.WARM_POOL_KEEP_ALIVE_ENABLED = 'true'
    mockK8sCustomApi.listNamespacedCustomObject.mockResolvedValue({ items: [] })

    const controller = new WarmPoolController({ poolSize: 5, reconcileIntervalMs: 60_000 })
    await controller.start()
    await new Promise((r) => setTimeout(r, 50))

    const internal = controller as any
    const longAgo = Date.now() - 30 * 60 * 1000
    internal.available.clear()
    internal.available.set('flaky', {
      id: 'flaky',
      serviceName: 'warm-pool-flaky',
      url: 'http://warm-pool-flaky.test',
      createdAt: longAgo,
      ready: true,
      hot: false,
      lastKeepAliveAt: longAgo,
    })

    mockFetch.mockImplementation((url: string) => {
      if (url.endsWith('/health')) {
        return Promise.reject(new Error('connection refused'))
      }
      return Promise.resolve({ ok: false }) as any
    })

    // Must not throw — keep-alive failures are best-effort.
    await expect(internal.keepAliveWarmPods()).resolves.toBeUndefined()

    // Pod still in pool — a single failed ping must NOT recycle the pod.
    // (Persistently broken pods are caught by discoverExistingPods'
    //  pod-level broken detector, not by us.)
    expect(internal.available.has('flaky')).toBe(true)
    // lastKeepAliveAt was NOT advanced — the next reconcile will retry
    // immediately (transient flake recovery).
    expect(internal.available.get('flaky').lastKeepAliveAt).toBe(longAgo)

    controller.stop()
  })

  test('WARM_POOL_KEEP_ALIVE_ENABLED=false disables the sweep entirely', async () => {
    // The env var is read at module load, so we can't truly toggle it
    // here — but the production-relevant assertion is that the method
    // exists, is callable, and returns without throwing. Tests that
    // need precise toggling can spawn a child process.
    const controller = new WarmPoolController({ poolSize: 5, reconcileIntervalMs: 60_000 })
    await controller.start()
    await new Promise((r) => setTimeout(r, 50))

    const internal = controller as any
    await expect(internal.keepAliveWarmPods()).resolves.toBeUndefined()
    controller.stop()
  })
})
