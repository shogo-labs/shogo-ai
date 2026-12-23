// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Tests for src/lib/runtime/build-project-env.ts — the shared env-var
 * builder used by the K8s WarmPoolController, metal, and desktop/host
 * runtime spawns. Pulls together prisma, model-catalog, agent-runtime
 * templates, ai-proxy-token, runtime-token, and project user context —
 * every one of those is mocked below.
 */

import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test'

// ─── Mocks (must run BEFORE the dynamic import) ────────────────────────────

const findUniqueProjectMock = mock(async (_: any): Promise<any> => null)
mock.module('../lib/prisma', () => ({
  prisma: { project: { findUnique: findUniqueProjectMock } },
  SubscriptionStatus: {
    active: 'active',
    past_due: 'past_due',
    canceled: 'canceled',
    incomplete: 'incomplete',
    incomplete_expired: 'incomplete_expired',
    trialing: 'trialing',
    unpaid: 'unpaid',
    paused: 'paused',
  },
  BillingInterval: { monthly: 'monthly', annual: 'annual' },
}))

const generateProxyTokenMock = mock(
  async (_pid: string, _wsId: string | null, _uid: string, _ttl: number) => 'proxy-token-stub'
)
mock.module('../lib/ai-proxy-token', () => ({ generateProxyToken: generateProxyTokenMock }))

const deriveRuntimeTokenMock = mock((_pid: string) => 'runtime-token-stub')
const deriveWebhookTokenMock = mock((_pid: string) => 'webhook-token-stub')
mock.module('../lib/runtime-token', () => ({
  deriveRuntimeToken: deriveRuntimeTokenMock,
  deriveWebhookToken: deriveWebhookTokenMock,
}))

const getProjectOwnerUserIdMock = mock(async (_pid: string) => 'owner-user-id')
mock.module('../lib/project-user-context', () => ({
  getProjectOwnerUserId: getProjectOwnerUserIdMock,
}))

const getAgentModeOverridesMock = mock(() => ({}) as { basic?: string; advanced?: string })
const getAutoTierOverridesMock = mock(
  () => ({}) as { economy?: string; standard?: string; premium?: string },
)
// Real-enough provider inference for the env builder: custom for mimo-*, else openai/anthropic.
const inferProviderFromModelMock = mock((id: string, fallback = 'custom') => {
  if (id.startsWith('gpt')) return 'openai'
  if (id.startsWith('claude')) return 'anthropic'
  if (id.startsWith('mimo')) return 'custom'
  return fallback
})
// Mirrors the real fallback-only branch of getModelTier() (no catalog lookup —
// `getMergedModelEntrySync` is mocked separately below to return undefined for
// everything except `local-premium`), and the real AGENT_MODE_DEFAULTS.
// agent-model-defaults.ts imports both of these from `@shogo/model-catalog`
// alongside the three above; omitting them from this mock leaves the named
// import unbound, which either hard-fails module load or throws the first
// time either function is called deep inside buildProjectEnv/buildWorkspaceEnv.
const getModelTierMock = mock((id: string) => {
  const lower = id.toLowerCase()
  if (lower.includes('opus')) return 'premium'
  if (lower.includes('haiku') || lower.includes('nano') || lower.includes('mini')) return 'economy'
  return 'standard'
})
const resolveAgentModeDefaultMock = mock((mode: 'basic' | 'advanced') =>
  mode === 'basic' ? 'claude-haiku-4-5-20251001' : 'claude-sonnet-4-6',
)
mock.module('@shogo/model-catalog', () => ({
  getSupportedReasoningEfforts: () => [],
  getAgentModeOverrides: getAgentModeOverridesMock,
  getModelDollarCosts: (_m: string, _at?: Date) => ({ inputPerMillion: 0, outputPerMillion: 0, cachedInputPerMillion: 0, cacheWritePerMillion: 0 }),
  getAutoTierOverrides: getAutoTierOverridesMock,
  inferProviderFromModel: inferProviderFromModelMock,
  getModelTier: getModelTierMock,
  resolveAgentModeDefault: resolveAgentModeDefaultMock,
}))

// Public-model alias registry: only `hoshi-1.0` resolves, to its backing id.
const resolvePublicModelSyncMock = mock((publicId: string) =>
  publicId === 'hoshi-1.0'
    ? { publicId, displayName: 'Hoshi 1.0', backingModelId: 'mimo-v2.5', enabled: true }
    : null,
)
mock.module('../services/public-models.service', () => ({
  resolvePublicModelSync: resolvePublicModelSyncMock,
}))

const getAgentTemplateByIdMock = mock((_id: string) => null as { techStack?: string } | null)
mock.module('@shogo/agent-runtime/src/agent-templates', () => ({
  getAgentTemplateById: getAgentTemplateByIdMock,
}))

// Pure string-formatter in prod; mocked here to avoid loading the heavy
// Knative/k8s client module (and to make the derived URL deterministic).
const getPreviewUrlMock = mock((projectId: string) => `https://${projectId}.preview.staging.shogo.ai`)
mock.module('../lib/knative-project-manager', () => ({
  getPreviewUrl: getPreviewUrlMock,
}))

// buildProjectEnv resolves agent model defaults via agent-model-defaults.ts's
// isModelAccessibleForWorkspace(), which calls billingService.hasAdvancedModelAccess().
// Without this, the real service falls through to a live prisma.workspace.findUnique()
// lookup that has no reachable Postgres in test/CI, throwing an unhandled ECONNREFUSED.
mock.module('../services/billing.service', () => ({
  hasAdvancedModelAccess: async () => true,
}))

const isDockerClassEnabledMock = mock(() => false)
mock.module('../lib/runtime-class-setting', () => ({
  isDockerClassEnabled: isDockerClassEnabledMock,
}))

const { buildProjectEnv, buildPublishedProjectEnv } = await import('../lib/runtime/build-project-env')

// ─── lifecycle ─────────────────────────────────────────────────────────────

const SAVED_ENV: Record<string, string | undefined> = {}
const ENV_KEYS = [
  'SYSTEM_NAMESPACE',
  'SHOGO_PUBLIC_API_URL',
  'APP_URL',
  'API_PORT',
  'API_HOST',
  'S3_WORKSPACES_BUCKET',
  'S3_REGION',
  'S3_ENDPOINT',
  'S3_FORCE_PATH_STYLE',
  'SHOGO_VOICE_MODE',
  'SHOGO_DEMO_VOICE',
  'SHOGO_MOCK_CAPTURE_DIR',
  'OTEL_EXPORTER_OTLP_ENDPOINT',
  'SIGNOZ_INGESTION_KEY',
  'BETTER_AUTH_URL',
  'SECRETS_ENCRYPTION_KEY',
] as const

beforeEach(() => {
  for (const k of ENV_KEYS) {
    SAVED_ENV[k] = process.env[k]
    delete process.env[k]
  }
  findUniqueProjectMock.mockReset()
  // Default to a minimal EXISTING row: buildProjectEnv now throws
  // ProjectNotFoundError when the lookup returns nothing, so `null` is an
  // error case rather than a neutral default. Tests that exercise the
  // not-found path opt in explicitly.
  findUniqueProjectMock.mockImplementation(async () => ({
    workspaceId: null,
    name: null,
    settings: null,
    cloudSyncMode: null,
    workspace: null,
  }))
  generateProxyTokenMock.mockReset()
  generateProxyTokenMock.mockImplementation(async () => 'proxy-token-stub')
  deriveRuntimeTokenMock.mockReset()
  deriveRuntimeTokenMock.mockImplementation(() => 'runtime-token-stub')
  deriveWebhookTokenMock.mockReset()
  deriveWebhookTokenMock.mockImplementation(() => 'webhook-token-stub')
  getProjectOwnerUserIdMock.mockReset()
  getProjectOwnerUserIdMock.mockImplementation(async () => 'owner-user-id')
  getAgentModeOverridesMock.mockReset()
  getAgentModeOverridesMock.mockImplementation(() => ({}))
  getAutoTierOverridesMock.mockReset()
  getAutoTierOverridesMock.mockImplementation(() => ({}))
  inferProviderFromModelMock.mockClear()
  resolvePublicModelSyncMock.mockClear()
  getAgentTemplateByIdMock.mockReset()
  getAgentTemplateByIdMock.mockImplementation(() => null)
  getPreviewUrlMock.mockReset()
  getPreviewUrlMock.mockImplementation(
    (projectId: string) => `https://${projectId}.preview.staging.shogo.ai`,
  )
  isDockerClassEnabledMock.mockReset()
  isDockerClassEnabledMock.mockImplementation(() => false)
})

afterEach(() => {
  for (const k of ENV_KEYS) {
    if (SAVED_ENV[k] === undefined) delete process.env[k]
    else process.env[k] = SAVED_ENV[k]
  }
})

// ─── core fields ──────────────────────────────────────────────────────────

describe('buildProjectEnv — always-present fields', () => {
  test('always sets PROJECT_ID', async () => {
    const env = await buildProjectEnv('proj-1')
    expect(env.PROJECT_ID).toBe('proj-1')
  })

  test('always sets RUNTIME_AUTH_SECRET and WEBHOOK_TOKEN from the derive helpers', async () => {
    deriveRuntimeTokenMock.mockImplementation((pid) => `r-${pid}`)
    deriveWebhookTokenMock.mockImplementation((pid) => `w-${pid}`)
    const env = await buildProjectEnv('proj-2')
    expect(env.RUNTIME_AUTH_SECRET).toBe('r-proj-2')
    expect(env.WEBHOOK_TOKEN).toBe('w-proj-2')
    expect(deriveRuntimeTokenMock).toHaveBeenCalledTimes(1)
    expect(deriveWebhookTokenMock).toHaveBeenCalledTimes(1)
  })

  // SHO-125 §4b: the API calls a project's runtime with the WORKSPACE token, so
  // the pod must hold that exact token or its byte-compare fast path can never
  // match. RUNTIME_AUTH_SECRET stays the project token because it is also the
  // pod's outbound credential (see the comment in build-project-env.ts).
  test('adds the workspace token the API authenticates with, without displacing the project token', async () => {
    const { deriveWorkspaceRuntimeToken } = await import('../lib/workspace-runtime-token')
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-42',
      name: null,
      settings: null,
      cloudSyncMode: null,
      workspace: null,
    }))
    const env = await buildProjectEnv('proj-9')
    expect(env.WORKSPACE_RUNTIME_AUTH_SECRET).toBe(deriveWorkspaceRuntimeToken('ws-42'))
    expect(env.WORKSPACE_RUNTIME_AUTH_SECRET.startsWith('wrt_v1_ws-42_')).toBe(true)
    expect(env.RUNTIME_AUTH_SECRET).toBe('runtime-token-stub')
  })

  test('omits the workspace token when the project has no workspace', async () => {
    const env = await buildProjectEnv('proj-10')
    expect(env.WORKSPACE_RUNTIME_AUTH_SECRET).toBeUndefined()
  })
})

// ─── proxy URLs ────────────────────────────────────────────────────────────

describe('buildProjectEnv — proxy URLs', () => {
  test('uses in-cluster DNS when SYSTEM_NAMESPACE is set', async () => {
    process.env.SYSTEM_NAMESPACE = 'shogo-staging'
    const env = await buildProjectEnv('proj-3')
    const base = 'http://api.shogo-staging.svc.cluster.local'
    expect(env.AI_PROXY_URL).toBe(`${base}/api/ai/v1`)
    expect(env.ANTHROPIC_PROXY_URL).toBe(`${base}/api/ai/anthropic`)
    expect(env.OPENAI_PROXY_URL).toBe(`${base}/api/ai/v1`)
    expect(env.TOOLS_PROXY_URL).toBe(`${base}/api/tools`)
    expect(env.SHOGO_API_URL).toBe(base)
  })

  test('falls back to API_HOST/API_PORT when no SYSTEM_NAMESPACE', async () => {
    process.env.API_HOST = 'host.docker.internal'
    process.env.API_PORT = '7777'
    const env = await buildProjectEnv('proj-4')
    expect(env.AI_PROXY_URL).toBe('http://host.docker.internal:7777/api/ai/v1')
    expect(env.SHOGO_API_URL).toBe('http://host.docker.internal:7777')
  })

  test('default fallback is http://localhost:8002 when nothing is set', async () => {
    const env = await buildProjectEnv('proj-5')
    expect(env.AI_PROXY_URL).toBe('http://localhost:8002/api/ai/v1')
    expect(env.ANTHROPIC_PROXY_URL).toBe('http://localhost:8002/api/ai/anthropic')
    expect(env.OPENAI_PROXY_URL).toBe('http://localhost:8002/api/ai/v1')
    expect(env.SHOGO_API_URL).toBe('http://localhost:8002')
  })

  test('SYSTEM_NAMESPACE wins over API_HOST / API_PORT', async () => {
    process.env.SYSTEM_NAMESPACE = 'shogo-prod'
    process.env.API_HOST = 'should-be-ignored'
    process.env.API_PORT = '9999'
    const env = await buildProjectEnv('proj-6')
    expect(env.AI_PROXY_URL).toBe('http://api.shogo-prod.svc.cluster.local/api/ai/v1')
  })

  // Metal microVMs run OUTSIDE the OKE cluster: the in-cluster service DNS is
  // unresolvable from the guest, so LLM turns 502'd with "Provider error:
  // Connection error". forMetal must pin the proxy + API URLs to the PUBLIC base.
  test('forMetal uses the PUBLIC API URL, not the in-cluster DNS', async () => {
    process.env.SYSTEM_NAMESPACE = 'shogo-prod'
    process.env.SHOGO_PUBLIC_API_URL = 'https://studio.shogo.ai'
    const env = await buildProjectEnv('proj-metal', { forMetal: true })
    expect(env.AI_PROXY_URL).toBe('https://studio.shogo.ai/api/ai/v1')
    expect(env.ANTHROPIC_PROXY_URL).toBe('https://studio.shogo.ai/api/ai/anthropic')
    expect(env.OPENAI_PROXY_URL).toBe('https://studio.shogo.ai/api/ai/v1')
    // Web search / Composio / embeddings proxy must ALSO use the reachable
    // public URL on metal — otherwise serperSearch builds an unreachable /
    // invalid URL and every web search fails ("fetch() URL is invalid").
    expect(env.TOOLS_PROXY_URL).toBe('https://studio.shogo.ai/api/tools')
    // trust-resolver reads SHOGO_API_URL — must also be the reachable public URL.
    expect(env.SHOGO_API_URL).toBe('https://studio.shogo.ai')
  })

  test('forMetal sets SHOGO_DURABILITY_HOST_MEDIATED so the guest skips direct S3 persist', async () => {
    process.env.SYSTEM_NAMESPACE = 'shogo-prod'
    process.env.SHOGO_PUBLIC_API_URL = 'https://studio.shogo.ai'
    const env = await buildProjectEnv('proj-metal-durability', { forMetal: true })
    expect(env.SHOGO_DURABILITY_HOST_MEDIATED).toBe('1')
  })

  test('forMetal injects a per-project HOME_STATE_KEY derived from the master key', async () => {
    process.env.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
    const a = await buildProjectEnv('proj-home-a', { forMetal: true })
    const b = await buildProjectEnv('proj-home-b', { forMetal: true })
    expect(Buffer.from(a.HOME_STATE_KEY, 'base64').length).toBe(32)
    expect(a.HOME_STATE_KEY_VERSION).toBe('1')
    expect(a.HOME_STATE_KEY).not.toBe(b.HOME_STATE_KEY)
    expect(a.HOME_STATE_KEY).not.toBe(process.env.SECRETS_ENCRYPTION_KEY)
    expect((await buildProjectEnv('proj-home-a', { forMetal: true })).HOME_STATE_KEY).toBe(a.HOME_STATE_KEY)
  })

  test('no HOME_STATE_KEY without a master key, or off metal', async () => {
    expect((await buildProjectEnv('proj-home-c', { forMetal: true })).HOME_STATE_KEY).toBeUndefined()
    process.env.SECRETS_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64')
    expect((await buildProjectEnv('proj-home-d')).HOME_STATE_KEY).toBeUndefined()
  })

  test('non-metal callers do not set SHOGO_DURABILITY_HOST_MEDIATED', async () => {
    process.env.SYSTEM_NAMESPACE = 'shogo-prod'
    const env = await buildProjectEnv('proj-knative-durability')
    expect(env.SHOGO_DURABILITY_HOST_MEDIATED).toBeUndefined()
  })

  test('forMetal falls back to APP_URL and strips a trailing slash', async () => {
    process.env.SYSTEM_NAMESPACE = 'shogo-prod'
    process.env.APP_URL = 'https://staging.shogo.ai/'
    const env = await buildProjectEnv('proj-metal-2', { forMetal: true })
    expect(env.AI_PROXY_URL).toBe('https://staging.shogo.ai/api/ai/v1')
    expect(env.SHOGO_API_URL).toBe('https://staging.shogo.ai')
  })

  test('forMetal with no public URL configured falls back to in-cluster DNS (logs error)', async () => {
    process.env.SYSTEM_NAMESPACE = 'shogo-prod'
    const env = await buildProjectEnv('proj-metal-3', { forMetal: true })
    expect(env.AI_PROXY_URL).toBe('http://api.shogo-prod.svc.cluster.local/api/ai/v1')
  })

  test('non-metal callers still use the in-cluster DNS even when a public URL is set', async () => {
    process.env.SYSTEM_NAMESPACE = 'shogo-prod'
    process.env.SHOGO_PUBLIC_API_URL = 'https://studio.shogo.ai'
    const env = await buildProjectEnv('proj-knative')
    expect(env.AI_PROXY_URL).toBe('http://api.shogo-prod.svc.cluster.local/api/ai/v1')
  })
})

// ─── OTEL telemetry + public URL passthroughs (metal parity) ──────────────
//
// The k8s warm-pool / Knative pod templates inject these; metal microVMs are
// assigned solely from buildProjectEnv, so it must forward them or metal-hosted
// runtimes go dark in SigNoz (no traces/logs) and build broken OAuth callback /
// embed URLs.
describe('buildProjectEnv — OTEL + public URL passthroughs', () => {
  test('forwards OTEL endpoint, service name, and ingestion key when set', async () => {
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'https://ingest.us.signoz.cloud:443'
    process.env.SIGNOZ_INGESTION_KEY = 'ingest-key-123'
    const env = await buildProjectEnv('proj-otel')
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBe('https://ingest.us.signoz.cloud:443')
    expect(env.OTEL_SERVICE_NAME).toBe('shogo-runtime')
    expect(env.SIGNOZ_INGESTION_KEY).toBe('ingest-key-123')
  })

  test('omits all OTEL vars when the endpoint is unset (no partial telemetry config)', async () => {
    process.env.SIGNOZ_INGESTION_KEY = 'orphan-key'
    const env = await buildProjectEnv('proj-otel-none')
    expect(env.OTEL_EXPORTER_OTLP_ENDPOINT).toBeUndefined()
    expect(env.OTEL_SERVICE_NAME).toBeUndefined()
    expect(env.SIGNOZ_INGESTION_KEY).toBeUndefined()
  })

  test('forwards BETTER_AUTH_URL and SHOGO_PUBLIC_API_URL when set', async () => {
    process.env.BETTER_AUTH_URL = 'https://studio.shogo.ai'
    process.env.SHOGO_PUBLIC_API_URL = 'https://studio.shogo.ai'
    const env = await buildProjectEnv('proj-public')
    expect(env.BETTER_AUTH_URL).toBe('https://studio.shogo.ai')
    expect(env.SHOGO_PUBLIC_API_URL).toBe('https://studio.shogo.ai')
  })

  test('omits the public URL passthroughs when unset', async () => {
    const env = await buildProjectEnv('proj-public-none')
    expect(env.BETTER_AUTH_URL).toBeUndefined()
    expect(env.SHOGO_PUBLIC_API_URL).toBeUndefined()
  })
})

// ─── PUBLIC_PREVIEW_URL (cloud preview link) ──────────────────────────────
//
// Pooled/warm pods learn their project env through this builder. Without
// PUBLIC_PREVIEW_URL the runtime falls back to a localhost link the user
// can't open (and the gateway's localhost→preview rewriter stays disabled),
// so it MUST be injected for cloud (k8s) — but never for desktop/host, where
// localhost IS the URL the user opens.
describe('buildProjectEnv — PUBLIC_PREVIEW_URL', () => {
  test('injects the deterministic preview URL in k8s (SYSTEM_NAMESPACE set)', async () => {
    process.env.SYSTEM_NAMESPACE = 'shogo-staging'
    const env = await buildProjectEnv('proj-pp')
    expect(env.PUBLIC_PREVIEW_URL).toBe('https://proj-pp.preview.staging.shogo.ai')
    expect(getPreviewUrlMock).toHaveBeenCalledWith('proj-pp')
  })

  test('omits PUBLIC_PREVIEW_URL off-cluster (desktop / local — no SYSTEM_NAMESPACE)', async () => {
    const env = await buildProjectEnv('proj-pp-local')
    expect(env.PUBLIC_PREVIEW_URL).toBeUndefined()
    expect(getPreviewUrlMock).not.toHaveBeenCalled()
  })

  test('swallows a getPreviewUrl failure without blocking the rest of the env build', async () => {
    process.env.SYSTEM_NAMESPACE = 'shogo-staging'
    getPreviewUrlMock.mockImplementation(() => {
      throw new Error('preview config missing')
    })
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    const env = await buildProjectEnv('proj-pp-fail')
    expect(env.PUBLIC_PREVIEW_URL).toBeUndefined()
    expect(env.PROJECT_ID).toBe('proj-pp-fail')
    expect(env.RUNTIME_AUTH_SECRET).toBe('runtime-token-stub')
    errorSpy.mockRestore()
  })
})

// ─── project-derived fields (DB hit) ──────────────────────────────────────

describe('buildProjectEnv — project-derived fields', () => {
  test('throws ProjectNotFoundError when the project row is missing (deleted project)', async () => {
    // Regression: this used to return a half-built env — no AI_PROXY_TOKEN but
    // AI_PROXY_URL set anyway — which the guest rejects with an opaque
    // "/pool/assign failed (400): Reconfigure failed" that the caller then
    // retried against every metal host. A missing row must fail typed instead.
    findUniqueProjectMock.mockImplementation(async () => null)
    let caught: any
    try {
      await buildProjectEnv('proj-missing')
    } catch (err) {
      caught = err
    }
    expect(caught?.name).toBe('ProjectNotFoundError')
    expect(caught?.projectId).toBe('proj-missing')
  })

  test('sets WORKSPACE_ID and AGENT_NAME when present on the row (TEMPLATE_ID is intentionally not exported)', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      templateId: 'tmpl-next',
      name: 'My Agent',
      settings: null,
      workspace: null,
    }))
    const env = await buildProjectEnv('proj-set')
    expect(env.WORKSPACE_ID).toBe('ws-1')
    expect(env.AGENT_NAME).toBe('My Agent')
    // Confirm the legacy TEMPLATE_ID env stays unset even when the
    // project row still has a templateId column.
    expect(env.TEMPLATE_ID).toBeUndefined()
  })

  test('defaults COMPOSIO_USER_SCOPE to "workspace" when scope is null', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { composioScope: null },
    }))
    const env = await buildProjectEnv('proj-cs')
    expect(env.COMPOSIO_USER_SCOPE).toBe('workspace')
  })

  test('respects scope="project" when set on the workspace', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { composioScope: 'project' },
    }))
    const env = await buildProjectEnv('proj-cs-p')
    expect(env.COMPOSIO_USER_SCOPE).toBe('project')
  })

  test('falls back to "workspace" for any non-{project, workspace} scope value', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { composioScope: 'rogue-value' },
    }))
    const env = await buildProjectEnv('proj-cs-bad')
    expect(env.COMPOSIO_USER_SCOPE).toBe('workspace')
  })

  test('sets MOUNT_WORKSPACE=false when settings.mountWorkspace is false', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      settings: { mountWorkspace: false },
    }))
    const env = await buildProjectEnv('proj-no-mount')
    expect(env.MOUNT_WORKSPACE).toBe('false')
  })

  test('omits MOUNT_WORKSPACE when settings.mountWorkspace is true (the default)', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      settings: { mountWorkspace: true },
    }))
    const env = await buildProjectEnv('proj-mount')
    expect(env.MOUNT_WORKSPACE).toBeUndefined()
  })

  test('prefers settings.techStackId over template lookup', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      templateId: 'tmpl-x',
      settings: { techStackId: 'expo-router' },
    }))
    getAgentTemplateByIdMock.mockImplementation(() => ({ techStack: 'next-15' }))
    const env = await buildProjectEnv('proj-ts-settings')
    expect(env.TECH_STACK_ID).toBe('expo-router')
    expect(getAgentTemplateByIdMock).not.toHaveBeenCalled() // settings won, no template lookup
  })

  test('omits TECH_STACK_ID (and never falls back to template.techStack) when settings has no techStackId', async () => {
    // Marketplace consolidation removed the template→techStack fallback
    // (build-project-env.ts:75–84). The env now relies exclusively on
    // settings.techStackId; assert that no template lookup happens and
    // TECH_STACK_ID stays unset when settings is empty.
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      templateId: 'tmpl-y',
      settings: {},
    }))
    getAgentTemplateByIdMock.mockImplementation(() => ({ techStack: 'next-15' }))
    const env = await buildProjectEnv('proj-ts-template')
    expect(env.TECH_STACK_ID).toBeUndefined()
    expect(getAgentTemplateByIdMock).not.toHaveBeenCalled()
  })

  test('sets TECH_STACK_ID when Postgres returns settings as a JSON string', async () => {
    // Regression: the home composer sends settings as JSON.stringify(...),
    // Postgres keeps it as a jsonb string scalar, and the raw property read
    // here returned undefined — so the pod never got TECH_STACK_ID and the
    // runtime seeded its `react-app` default over the user's Expo choice.
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      settings: JSON.stringify({ activeMode: 'canvas', techStackId: 'expo-app' }),
    }))
    const env = await buildProjectEnv('proj-ts-string-settings')
    expect(env.TECH_STACK_ID).toBe('expo-app')
  })

  test('reads boolean settings flags through the same string-encoded path', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      settings: JSON.stringify({ mountWorkspace: false, gitWorktreesEnabled: true }),
    }))
    const env = await buildProjectEnv('proj-flags-string-settings')
    expect(env.MOUNT_WORKSPACE).toBe('false')
    // Capability toggles (including git worktrees) are pulled from
    // Project.settings by the runtime. They are not seeded through env.
    expect(env.SHOGO_GIT_WORKTREES).toBeUndefined()
  })

  test('injects SHOGO_CLOUD_SYNC_MODE for an explicit "s3" project (pod default is git_only)', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      cloudSyncMode: 's3',
    }))
    const env = await buildProjectEnv('proj-sync-default')
    expect(env.SHOGO_CLOUD_SYNC_MODE).toBe('s3')
  })

  test('injects SHOGO_CLOUD_SYNC_MODE when cloudSyncMode is "dual_shadow"', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      cloudSyncMode: 'dual_shadow',
    }))
    const env = await buildProjectEnv('proj-sync-dual')
    expect(env.SHOGO_CLOUD_SYNC_MODE).toBe('dual_shadow')
  })

  test('injects SHOGO_CLOUD_SYNC_MODE when cloudSyncMode is "git_only"', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      cloudSyncMode: 'git_only',
    }))
    const env = await buildProjectEnv('proj-sync-git-only')
    expect(env.SHOGO_CLOUD_SYNC_MODE).toBe('git_only')
  })

  test('omits TECH_STACK_ID when neither settings nor template has one', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      templateId: 'tmpl-z',
      settings: {},
    }))
    getAgentTemplateByIdMock.mockImplementation(() => null)
    const env = await buildProjectEnv('proj-no-ts')
    expect(env.TECH_STACK_ID).toBeUndefined()
  })

  test('mints AI_PROXY_TOKEN with the resolved owner userId and 7-day TTL', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-owner-1',
      settings: {},
    }))
    getProjectOwnerUserIdMock.mockImplementation(async () => 'owner-x')
    generateProxyTokenMock.mockImplementation(async (pid, wsId, uid, ttl) =>
      `tok|${pid}|${wsId}|${uid}|${ttl}`
    )
    const env = await buildProjectEnv('proj-token')
    expect(env.AI_PROXY_TOKEN).toBe(
      `tok|proj-token|ws-owner-1|owner-x|${7 * 24 * 60 * 60 * 1000}`
    )
  })

  test('refuses to build an env when the proxy token cannot be minted', async () => {
    // The token failure is still logged, but we must NOT hand back an env
    // carrying AI_PROXY_URL with no AI_PROXY_TOKEN: configureAIProxy() rejects
    // that pair by design, so shipping it just moves the failure into the guest.
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-err',
      settings: {},
    }))
    generateProxyTokenMock.mockImplementation(async () => {
      throw new Error('signing key missing')
    })
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})

    let caught: any
    try {
      await buildProjectEnv('proj-token-fail')
    } catch (err) {
      caught = err
    }
    expect(caught?.message).toContain('AI proxy token unavailable')
    expect(errorSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('signing key missing')
    errorSpy.mockRestore()
  })

  test('never emits AI_PROXY_URL without AI_PROXY_TOKEN on the happy path either', async () => {
    const env = await buildProjectEnv('proj-invariant')
    expect(env.AI_PROXY_URL).toBeTruthy()
    expect(env.AI_PROXY_TOKEN).toBeTruthy()
  })
})

// ─── model overrides ──────────────────────────────────────────────────────

describe('buildProjectEnv — agent model overrides', () => {
  // agent-model-defaults.ts's resolveEffectiveAgentModelDefaults() always
  // falls back to AGENT_MODE_DEFAULTS (via resolveAgentModeDefault) when no
  // override is configured, rather than leaving the slot empty — a safe
  // default beats an unset AGENT_BASIC_MODEL/AGENT_ADVANCED_MODEL, which
  // would leave the spawned runtime with no model at all.
  test('falls back to the safe default basic + advanced models when the catalog returns empty', async () => {
    getAgentModeOverridesMock.mockImplementation(() => ({}))
    const env = await buildProjectEnv('proj-mo-empty')
    expect(env.AGENT_BASIC_MODEL).toBe('claude-haiku-4-5-20251001')
    expect(env.AGENT_ADVANCED_MODEL).toBe('claude-sonnet-4-6')
  })

  test('sets the configured AGENT_BASIC_MODEL and falls back to the safe default advanced model', async () => {
    getAgentModeOverridesMock.mockImplementation(() => ({ basic: 'claude-haiku-4-5' }))
    const env = await buildProjectEnv('proj-mo-basic')
    expect(env.AGENT_BASIC_MODEL).toBe('claude-haiku-4-5')
    expect(env.AGENT_ADVANCED_MODEL).toBe('claude-sonnet-4-6')
  })

  test('sets both when both are configured', async () => {
    getAgentModeOverridesMock.mockImplementation(() => ({
      basic: 'claude-haiku-4-5',
      advanced: 'claude-sonnet-4-5',
    }))
    const env = await buildProjectEnv('proj-mo-both')
    expect(env.AGENT_BASIC_MODEL).toBe('claude-haiku-4-5')
    expect(env.AGENT_ADVANCED_MODEL).toBe('claude-sonnet-4-5')
  })
})

// ─── auto-mode tier overrides ─────────────────────────────────────────────

describe('buildProjectEnv — auto tier overrides', () => {
  // Unlike the basic/advanced modes, the three Auto tiers always resolve to
  // AUTO_MODEL_DEFAULTS (economy/standard/premium) when unconfigured — the
  // full map is emitted so agent-runtime never silently falls back to its
  // own package-level hardcoded tier map (see the comment on
  // resolveEffectiveAgentModelDefaults()).
  test('falls back to the default economy/standard/premium tier map when no tiers are configured', async () => {
    getAutoTierOverridesMock.mockImplementation(() => ({}))
    const env = await buildProjectEnv('proj-auto-empty')
    expect(env.AGENT_AUTO_TIER_MAP).toBeDefined()
    // Premium deliberately shares the standard model: with no admin setting
    // there is nothing that justifies a Sonnet-class price (SHO-481).
    expect(JSON.parse(env.AGENT_AUTO_TIER_MAP!)).toEqual({
      economy: { id: 'gpt-5.4-nano', provider: 'openai' },
      standard: { id: 'claude-haiku-4-5-20251001', provider: 'anthropic' },
      premium: { id: 'claude-haiku-4-5-20251001', provider: 'anthropic' },
    })
  })

  test('resolves a public alias (hoshi-1.0) to its backing id + provider for all tiers', async () => {
    getAutoTierOverridesMock.mockImplementation(() => ({
      economy: 'hoshi-1.0',
      standard: 'hoshi-1.0',
      premium: 'hoshi-1.0',
    }))
    const env = await buildProjectEnv('proj-auto-hoshi')
    expect(env.AGENT_AUTO_TIER_MAP).toBeDefined()
    expect(JSON.parse(env.AGENT_AUTO_TIER_MAP!)).toEqual({
      economy: { id: 'mimo-v2.5', provider: 'custom' },
      standard: { id: 'mimo-v2.5', provider: 'custom' },
      premium: { id: 'mimo-v2.5', provider: 'custom' },
    })
  })

  test('passes a non-alias id through unchanged with an inferred provider, leaving unconfigured tiers on their defaults', async () => {
    getAutoTierOverridesMock.mockImplementation(() => ({ premium: 'claude-opus-4-7' }))
    const env = await buildProjectEnv('proj-auto-passthrough')
    expect(JSON.parse(env.AGENT_AUTO_TIER_MAP!)).toEqual({
      economy: { id: 'gpt-5.4-nano', provider: 'openai' },
      standard: { id: 'claude-haiku-4-5-20251001', provider: 'anthropic' },
      premium: { id: 'claude-opus-4-7', provider: 'anthropic' },
    })
  })
})

// ─── S3 config ────────────────────────────────────────────────────────────

describe('buildProjectEnv — S3 config', () => {
  test('omits the entire S3 block when S3_WORKSPACES_BUCKET is unset', async () => {
    const env = await buildProjectEnv('proj-no-s3')
    expect(env.S3_WORKSPACES_BUCKET).toBeUndefined()
    expect(env.S3_REGION).toBeUndefined()
    expect(env.S3_WATCH_ENABLED).toBeUndefined()
    expect(env.S3_SYNC_INTERVAL).toBeUndefined()
  })

  test('emits the full S3 block with us-east-1 default region', async () => {
    process.env.S3_WORKSPACES_BUCKET = 'my-bucket'
    const env = await buildProjectEnv('proj-s3')
    expect(env.S3_WORKSPACES_BUCKET).toBe('my-bucket')
    expect(env.S3_REGION).toBe('us-east-1')
    expect(env.S3_WATCH_ENABLED).toBe('true')
    expect(env.S3_SYNC_INTERVAL).toBe('30000')
  })

  test('honors a custom S3_REGION', async () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    process.env.S3_REGION = 'eu-west-2'
    const env = await buildProjectEnv('proj-s3-eu')
    expect(env.S3_REGION).toBe('eu-west-2')
  })

  test('forwards S3_ENDPOINT when set', async () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    process.env.S3_ENDPOINT = 'http://minio:9000'
    const env = await buildProjectEnv('proj-s3-ep')
    expect(env.S3_ENDPOINT).toBe('http://minio:9000')
  })

  test('forwards S3_FORCE_PATH_STYLE only when the value is exactly "true"', async () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    process.env.S3_FORCE_PATH_STYLE = 'true'
    let env = await buildProjectEnv('proj-s3-fps-1')
    expect(env.S3_FORCE_PATH_STYLE).toBe('true')

    process.env.S3_FORCE_PATH_STYLE = '1' // non-"true" string → omitted
    env = await buildProjectEnv('proj-s3-fps-2')
    expect(env.S3_FORCE_PATH_STYLE).toBeUndefined()
  })
})

// ─── voice / capture overrides ────────────────────────────────────────────

describe('buildProjectEnv — voice + capture overrides', () => {
  test('forwards SHOGO_VOICE_MODE when set', async () => {
    process.env.SHOGO_VOICE_MODE = 'mock'
    const env = await buildProjectEnv('proj-voice')
    expect(env.SHOGO_VOICE_MODE).toBe('mock')
  })

  test('SHOGO_DEMO_VOICE acts as an alias when SHOGO_VOICE_MODE is unset', async () => {
    process.env.SHOGO_DEMO_VOICE = 'mock'
    const env = await buildProjectEnv('proj-demo-voice')
    expect(env.SHOGO_VOICE_MODE).toBe('mock')
  })

  test('SHOGO_VOICE_MODE wins over SHOGO_DEMO_VOICE', async () => {
    process.env.SHOGO_VOICE_MODE = 'real'
    process.env.SHOGO_DEMO_VOICE = 'mock'
    const env = await buildProjectEnv('proj-voice-win')
    expect(env.SHOGO_VOICE_MODE).toBe('real')
  })

  test('omits SHOGO_VOICE_MODE when neither env var is set', async () => {
    const env = await buildProjectEnv('proj-voice-none')
    expect(env.SHOGO_VOICE_MODE).toBeUndefined()
  })

  test('forwards SHOGO_MOCK_CAPTURE_DIR when set', async () => {
    process.env.SHOGO_MOCK_CAPTURE_DIR = '/captures/run-1'
    const env = await buildProjectEnv('proj-capture')
    expect(env.SHOGO_MOCK_CAPTURE_DIR).toBe('/captures/run-1')
  })

  test('omits SHOGO_MOCK_CAPTURE_DIR when unset', async () => {
    const env = await buildProjectEnv('proj-no-capture')
    expect(env.SHOGO_MOCK_CAPTURE_DIR).toBeUndefined()
  })
})

// ─── always-on (paid instance tier → metal reaper exemption) ──────────────
//
// The metal substrate has no per-service min-scale, so buildProjectEnv signals
// SHOGO_ALWAYS_ON for paid tiers (minScale ≥ 1) and the metal-agent reaper
// skips those VMs. Uses the RAW workspace tier (no mobile tech-stack floor).
describe('buildProjectEnv — always-on (instance tier)', () => {
  test('omits SHOGO_ALWAYS_ON for the free micro tier (minScale 0)', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { instanceSize: 'micro' },
    }))
    const env = await buildProjectEnv('proj-micro')
    expect(env.SHOGO_ALWAYS_ON).toBeUndefined()
  })

  test('sets SHOGO_ALWAYS_ON=1 for a paid tier (small, minScale 1)', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { instanceSize: 'small' },
    }))
    const env = await buildProjectEnv('proj-small')
    expect(env.SHOGO_ALWAYS_ON).toBe('1')
  })

  test('sets SHOGO_ALWAYS_ON=1 for xlarge', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { instanceSize: 'xlarge' },
    }))
    const env = await buildProjectEnv('proj-xl')
    expect(env.SHOGO_ALWAYS_ON).toBe('1')
  })

  test('defaults to no always-on when the workspace/instanceSize is absent', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: null,
    }))
    const env = await buildProjectEnv('proj-no-ws')
    expect(env.SHOGO_ALWAYS_ON).toBeUndefined()
  })

  test('ignores an unrecognized instanceSize value (no crash, no flag)', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { instanceSize: 'bogus-tier' },
    }))
    const env = await buildProjectEnv('proj-bogus')
    expect(env.SHOGO_ALWAYS_ON).toBeUndefined()
  })
})

describe('buildProjectEnv — metal VM size', () => {
  test('sizes a standard metal VM from the tier', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { instanceSize: 'large' },
    }))
    const env = await buildProjectEnv('proj-large', { forMetal: true })
    expect(env.SHOGO_VM_VCPUS).toBe('4')
    expect(env.SHOGO_VM_MEM_MIB).toBe('4096')
  })

  test('treats an unrecognized tier as micro', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { instanceSize: 'bogus-tier' },
    }))
    const env = await buildProjectEnv('proj-bogus', { forMetal: true })
    expect(env.SHOGO_VM_MEM_MIB).toBe('2048')
  })

  test('leaves the size off non-metal envs', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { instanceSize: 'large' },
    }))
    const env = await buildProjectEnv('proj-k8s')
    expect(env.SHOGO_VM_MEM_MIB).toBeUndefined()
  })
})

// SHO-349: the workspace drive the host must grow to before it restores files.
describe('buildProjectEnv — workspace drive (SHO-349)', () => {
  test('sends the project’s own request as MiB', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspaceDiskGiB: 40,
      workspace: { instanceSize: 'medium' },
    }))
    const env = await buildProjectEnv('proj-disk', { forMetal: true })
    expect(env.SHOGO_VM_DISK_MIB).toBe(String(40 * 1024))
  })

  test('defaults to the fleet size when the project never asked', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspaceDiskGiB: null,
      workspace: { instanceSize: 'medium' },
    }))
    const env = await buildProjectEnv('proj-disk-default', { forMetal: true })
    expect(env.SHOGO_VM_DISK_MIB).toBe(String(20 * 1024))
  })

  test('never shrinks a stored size after a downgrade', async () => {
    // Lowered from `large` to `medium`: the drive already holds 80 GiB, so the
    // host must be told 80 GiB. The tier ceiling is a write-path gate in
    // `planDiskChange`, never a read-path clamp — clamping here would restore
    // 80 GiB of files into a 40 GiB file.
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspaceDiskGiB: 80,
      workspace: { instanceSize: 'medium' },
    }))
    const env = await buildProjectEnv('proj-disk-downgraded', { forMetal: true })
    expect(env.SHOGO_VM_DISK_MIB).toBe(String(80 * 1024))
  })

  test('leaves the drive size off non-metal envs', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspaceDiskGiB: 40,
      workspace: { instanceSize: 'medium' },
    }))
    const env = await buildProjectEnv('proj-disk-k8s')
    expect(env.SHOGO_VM_DISK_MIB).toBeUndefined()
  })
})

describe('buildProjectEnv — guest memory (Project.vmMemoryMiB)', () => {
  test('sends an operator-set request on metal', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      vmMemoryMiB: 8192,
      workspace: { instanceSize: 'micro' },
    }))
    const env = await buildProjectEnv('proj-mem', { forMetal: true })
    expect(env.SHOGO_VM_BOOT_MEM_MIB).toBe('8192')
  })

  test('is absent when unset, and off metal', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      vmMemoryMiB: null,
      workspace: { instanceSize: 'micro' },
    }))
    expect((await buildProjectEnv('proj-mem-none', { forMetal: true })).SHOGO_VM_BOOT_MEM_MIB).toBeUndefined()
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      vmMemoryMiB: 8192,
      workspace: { instanceSize: 'micro' },
    }))
    expect((await buildProjectEnv('proj-mem-k8s')).SHOGO_VM_BOOT_MEM_MIB).toBeUndefined()
  })
  test('sends an operator-set vCPU count on metal, absent when unset', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      vmMemoryMiB: 8192,
      vmVcpus: 4,
      workspace: { instanceSize: 'micro' },
    }))
    const env = await buildProjectEnv('proj-cpu', { forMetal: true })
    expect(env.SHOGO_VM_BOOT_VCPUS).toBe('4')
    expect(env.SHOGO_VM_BOOT_MEM_MIB).toBe('8192')
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      vmVcpus: null,
      workspace: { instanceSize: 'micro' },
    }))
    expect((await buildProjectEnv('proj-cpu-none', { forMetal: true })).SHOGO_VM_BOOT_VCPUS).toBeUndefined()
  })

  test('counts a picked machine against the workspace budget, capped at the budget', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      vmMemoryMiB: 8192,
      workspace: { instanceSize: 'large' },
    }))
    expect((await buildProjectEnv('proj-acct', { forMetal: true })).SHOGO_VM_MEM_MIB).toBe('8192')
    // Operator-set above a micro tier's 2 GiB budget: counted at the budget, not beyond it.
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      vmMemoryMiB: 8192,
      workspace: { instanceSize: 'micro' },
    }))
    expect((await buildProjectEnv('proj-acct-micro', { forMetal: true })).SHOGO_VM_MEM_MIB).toBe('2048')
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      vmMemoryMiB: null,
      workspace: { instanceSize: 'large' },
    }))
    expect((await buildProjectEnv('proj-acct-none', { forMetal: true })).SHOGO_VM_MEM_MIB).toBe('4096')
  })
})

// ─── Docker-capable ("Tier 2") project class ──────────────────────────────

describe('buildProjectEnv — SHOGO_RUNTIME_CLASS (Docker project class)', () => {
  test('omits SHOGO_RUNTIME_CLASS when settings.runtimeClass is not "docker"', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      settings: { runtimeClass: 'standard' },
    }))
    const env = await buildProjectEnv('proj-rc-standard')
    expect(env.SHOGO_RUNTIME_CLASS).toBeUndefined()
  })

  test('omits SHOGO_RUNTIME_CLASS when settings has no runtimeClass at all', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      settings: {},
    }))
    const env = await buildProjectEnv('proj-rc-unset')
    expect(env.SHOGO_RUNTIME_CLASS).toBeUndefined()
  })

  test('sets SHOGO_RUNTIME_CLASS=docker when settings.runtimeClass matches a docker-class tech stack and the platform gate is on', async () => {
    isDockerClassEnabledMock.mockImplementation(() => true)
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { instanceSize: 'large' },
      settings: { runtimeClass: 'docker', techStackId: 'docker-compose' },
    }))
    const env = await buildProjectEnv('proj-rc-docker')
    expect(env.SHOGO_RUNTIME_CLASS).toBe('docker')
  })

  test('ignores settings.runtimeClass="docker" when the tech stack is NOT docker-capable, logging the mismatch', async () => {
    // settings.runtimeClass alone must never grant the docker-class VM — only
    // the tech-stack registry's isDockerTechStack() can. See
    // build-project-env.ts for the rationale.
    isDockerClassEnabledMock.mockImplementation(() => true)
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      settings: { runtimeClass: 'docker', techStackId: 'vite-react' },
    }))
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    const env = await buildProjectEnv('proj-rc-mismatch')
    expect(env.SHOGO_RUNTIME_CLASS).toBeUndefined()
    expect(errorSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(
      'is not registered as docker-capable',
    )
    errorSpy.mockRestore()
  })

  test('ignores settings.runtimeClass="docker" when there is no tech stack at all', async () => {
    isDockerClassEnabledMock.mockImplementation(() => true)
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      settings: { runtimeClass: 'docker' },
    }))
    const env = await buildProjectEnv('proj-rc-no-stack')
    expect(env.SHOGO_RUNTIME_CLASS).toBeUndefined()
  })

  test('derives SHOGO_RUNTIME_CLASS=docker from a docker-class tech stack even with no settings.runtimeClass', async () => {
    // Nothing persists settings.runtimeClass today — the docker-compose stack
    // itself (registry vmClass: 'docker') is the real source of truth.
    isDockerClassEnabledMock.mockImplementation(() => true)
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { instanceSize: 'large' },
      settings: { techStackId: 'docker-compose' },
    }))
    const env = await buildProjectEnv('proj-rc-derived')
    expect(env.SHOGO_RUNTIME_CLASS).toBe('docker')
  })

  test('grants the docker VM on a micro workspace when the platform gate is on', async () => {
    // SHO-578: the retired instance-size floor is gone, so the platform flag
    // is the only gate — the size of the workspace is irrelevant. The VM is
    // accounted like any other (small capped at the tier), never the old
    // 16 GiB docker floor against a 2 GiB micro budget.
    isDockerClassEnabledMock.mockImplementation(() => true)
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { instanceSize: 'micro' },
      settings: { techStackId: 'docker-compose' },
    }))
    const env = await buildProjectEnv('proj-rc-micro', { forMetal: true })
    expect(env.SHOGO_RUNTIME_CLASS).toBe('docker')
    expect(env.SHOGO_VM_MEM_MIB).toBe('2048')
    expect(env.SHOGO_VM_MEM_MIB).not.toBe('16384')
  })

  test('boots a docker project at its picked machine size (SHOGO_VM_BOOT_MEM_MIB)', async () => {
    isDockerClassEnabledMock.mockImplementation(() => true)
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      vmMemoryMiB: 8192,
      workspace: { instanceSize: 'micro' },
      settings: { techStackId: 'docker-compose' },
    }))
    const env = await buildProjectEnv('proj-rc-machine', { forMetal: true })
    expect(env.SHOGO_RUNTIME_CLASS).toBe('docker')
    expect(env.SHOGO_VM_BOOT_MEM_MIB).toBe('8192')
  })

  test('accounts an XLarge picked machine at the micro budget while booting it at 32 GiB', async () => {
    // SHO-578 §E lets any workspace pick any preset. The host boots the picked
    // size, but the workspace budget only ever accounts the tier's own memory
    // (`accountedVmMemMiB`), so one big machine cannot evict the rest of a
    // micro workspace's running projects.
    isDockerClassEnabledMock.mockImplementation(() => true)
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      vmMemoryMiB: 32768,
      vmVcpus: 8,
      workspace: { instanceSize: 'micro' },
      settings: { techStackId: 'docker-compose' },
    }))
    const env = await buildProjectEnv('proj-rc-xlarge-micro', { forMetal: true })
    expect(env.SHOGO_RUNTIME_CLASS).toBe('docker')
    expect(env.SHOGO_VM_MEM_MIB).toBe('2048')
    expect(env.SHOGO_VM_BOOT_MEM_MIB).toBe('32768')
  })

  test('refuses with docker_class_disabled and a standard VM when the platform gate is off', async () => {
    isDockerClassEnabledMock.mockImplementation(() => false)
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      workspace: { instanceSize: 'micro' },
      settings: { techStackId: 'docker-compose' },
    }))
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    const env = await buildProjectEnv('proj-rc-gate-off', { forMetal: true })
    expect(env.SHOGO_RUNTIME_CLASS).toBeUndefined()
    expect(env.SHOGO_VM_MEM_MIB).toBe('2048')
    expect(errorSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(
      'runtime.docker_class_enabled) is off',
    )
    errorSpy.mockRestore()
  })

  test('does not derive docker class from an unrelated tech stack', async () => {
    isDockerClassEnabledMock.mockImplementation(() => true)
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      settings: { techStackId: 'vite-react' },
    }))
    const env = await buildProjectEnv('proj-rc-not-derived')
    expect(env.SHOGO_RUNTIME_CLASS).toBeUndefined()
  })

  test('sets SHOGO_EXPOSED_PORTS from the tech stack declared ports', async () => {
    isDockerClassEnabledMock.mockImplementation(() => true)
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      settings: { techStackId: 'docker-compose' },
    }))
    const env = await buildProjectEnv('proj-rc-ports')
    expect(env.SHOGO_EXPOSED_PORTS).toBe('8000,5432')
  })

  test('omits SHOGO_EXPOSED_PORTS for a stack that declares no ports', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      settings: { techStackId: 'vite-react' },
    }))
    const env = await buildProjectEnv('proj-rc-no-ports')
    expect(env.SHOGO_EXPOSED_PORTS).toBeUndefined()
  })

  test('refuses (falls back to standard) when requested but the platform gate is off, logging loudly', async () => {
    isDockerClassEnabledMock.mockImplementation(() => false)
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      settings: { runtimeClass: 'docker', techStackId: 'docker-compose' },
    }))
    const errorSpy = spyOn(console, 'error').mockImplementation(() => {})
    const env = await buildProjectEnv('proj-rc-gated-off')
    expect(env.SHOGO_RUNTIME_CLASS).toBeUndefined()
    expect(errorSpy.mock.calls.map((c) => c.join(' ')).join('\n')).toContain(
      'runtime.docker_class_enabled',
    )
    errorSpy.mockRestore()
  })
})

// ─── return shape ─────────────────────────────────────────────────────────

describe('buildProjectEnv — return shape', () => {
  test('returns a plain Record<string,string> (no nested objects, no nulls)', async () => {
    process.env.S3_WORKSPACES_BUCKET = 'b'
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      name: 'Agent',
      settings: {},
    }))
    const env = await buildProjectEnv('proj-shape')
    for (const [k, v] of Object.entries(env)) {
      expect(typeof k).toBe('string')
      expect(typeof v).toBe('string')
    }
  })
})

// ─── published mode (SHO-587) ──────────────────────────────────────────────

describe('buildPublishedProjectEnv — publish artifact signal', () => {
  test('tells the pod its pages come from the publish artifact, not a boot export', async () => {
    findUniqueProjectMock.mockImplementation(async () => ({
      workspaceId: 'ws-1',
      name: 'Samsara',
      settings: {},
    }))

    const env = await buildPublishedProjectEnv('proj-pub', 'samsara')

    // `SHOGO_PUBLISHED_WEB=artifact` is what keeps `expo export` out of the
    // published boot (a ~2 GB build on a 1 GiB instance, SHO-587).
    expect(env.SHOGO_PUBLISHED_MODE).toBe('true')
    expect(env.SHOGO_PUBLISHED_WEB).toBe('artifact')
    expect(env.PUBLISHED_SUBDOMAIN).toBe('samsara')
    // The published source is keyed by environment (SHO-737 §A): a metal
    // published runtime holds one environment per project and refuses `staging`,
    // so it must say `production` rather than leave the key off — a pod that
    // cannot name its environment cannot find its own source.
    expect(env.PUBLISHED_ENVIRONMENT).toBe('production')
  })
})
