// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Tools Proxy Tests
 *
 * Validates the third-party tools passthrough proxy:
 * - Response headers are sanitized (content-encoding/content-length stripped)
 * - Auth enforcement (missing/invalid tokens rejected)
 * - Upstream path extraction
 *
 * The content-encoding regression is critical: Bun's fetch() auto-decompresses
 * gzip/br responses but the proxy was forwarding the original content-encoding
 * header, causing downstream clients to try decompressing already-decompressed
 * data (ZlibError). See commit b9188d75.
 *
 * Run: bun test apps/api/src/__tests__/tools-proxy.test.ts
 */

import { afterEach, beforeEach, describe, test, expect, mock } from 'bun:test'
import { Hono } from 'hono'

const resolveApiKeyMock = mock(async (_key: string) => null as any)
const findProjectMock = mock(async (_args: any) => null as any)
const PROJECTS_BY_WORKSPACE: Record<string, string[]> = {
  'workspace-1': ['project-1', 'project-2'],
  'w-77': ['p-77'],
}
const findFirstProjectMock = mock(async (args: any) =>
  PROJECTS_BY_WORKSPACE[args?.where?.workspaceId]?.includes(args?.where?.id) ? { id: args.where.id } : null,
)
const getSocialContentProviderMock = mock(async () => {
  throw new Error('social provider not stubbed')
})

class SocialProviderErrorMock extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
    this.name = 'SocialProviderError'
  }
}

mock.module('../routes/api-keys', () => ({
  resolveApiKey: resolveApiKeyMock,
}))

mock.module('../lib/prisma', () => ({
  prisma: {
    project: {
      findUnique: (args: any) => findProjectMock(args),
      findFirst: (args: any) => findFirstProjectMock(args),
    },
  },
}))

mock.module('../services/social-content', () => ({
  getSocialContentProvider: () => getSocialContentProviderMock(),
  SocialProviderError: SocialProviderErrorMock,
}))

const checkUsageBalanceMock = mock(async (_workspaceId: string) => ({ ok: true }))
const consumeUsageMock = mock(async (_params: any) => ({ success: true, remainingIncludedUsd: 1 }))
// Mirrors `usageLimitErrorPayload`'s real contract, `status` included: the
// route returns that status, so a stub without it answers 200 (SHO-713).
const usageLimitErrorPayloadMock = mock((reason?: string) => ({
  code: reason || 'usage_limit_reached',
  message: "You've reached your usage limit.",
  status: reason === 'account_banned' ? 403 : 402,
}))

mock.module('../services/billing.service', () => ({
  checkUsageBalance: (workspaceId: string) => checkUsageBalanceMock(workspaceId),
  consumeUsage: (params: any) => consumeUsageMock(params),
  usageLimitErrorPayload: (reason?: string) => usageLimitErrorPayloadMock(reason),
}))

const ENV_KEYS = [
  'AI_PROXY_SECRET',
  'COMPOSIO_API_KEY',
  'SERPER_API_KEY',
  'OPENAI_API_KEY',
  'SHOGO_API_KEY',
  'SHOGO_CLOUD_URL',
  'LOCAL_LLM_BASE_URL',
  'LOCAL_EMBEDDING_MODEL',
  'LOCAL_EMBEDDING_DIMENSIONS',
  'SHOGO_LOCAL_MODE',
  'AI_MODE',
] as const
let savedEnv: Record<string, string | undefined> = {}

beforeEach(() => {
  savedEnv = {}
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key]
    delete process.env[key]
  }
  process.env.AI_PROXY_SECRET = 'tools-proxy-test-secret'
  resolveApiKeyMock.mockClear()
  resolveApiKeyMock.mockImplementation(async () => null)
  findProjectMock.mockReset()
  findProjectMock.mockImplementation(async () => null)
  getSocialContentProviderMock.mockReset()
  getSocialContentProviderMock.mockImplementation(async () => {
    throw new Error('social provider not stubbed')
  })
  checkUsageBalanceMock.mockReset()
  checkUsageBalanceMock.mockImplementation(async () => ({ ok: true }))
  consumeUsageMock.mockReset()
  consumeUsageMock.mockImplementation(async () => ({ success: true, remainingIncludedUsd: 1 }))
  usageLimitErrorPayloadMock.mockReset()
  usageLimitErrorPayloadMock.mockImplementation((reason?: string) => ({
    code: reason || 'usage_limit_reached',
    message: "You've reached your usage limit.",
    status: reason === 'account_banned' ? 403 : 402,
  }))
})

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  delete (globalThis as any).fetch
})

async function makeToken() {
  const { generateProxyToken } = await import('../lib/ai-proxy-token')
  return generateProxyToken('project-1', 'workspace-1', 'user-1')
}

async function makeApp() {
  const { toolsProxyRoutes } = await import('../routes/tools-proxy')
  const app = new Hono()
  app.route('/', toolsProxyRoutes())
  return app
}

describe('Tools Proxy', () => {
  describe('Response header sanitization (ZlibError regression)', () => {
    // The actual skip-list constants live in `apps/api/src/lib/proxy-headers.ts`
    // (shared with marketplace.ts and integrations.ts). These tests assert
    // that tools-proxy uses the response-flavoured skip list (which strips
    // content-encoding/content-length) when building the response, and the
    // request-flavoured skip list (which doesn't) when forwarding.

    test('RESPONSE_FORWARD_SKIP_HEADERS contains content-encoding and content-length', async () => {
      const { RESPONSE_FORWARD_SKIP_HEADERS } = await import('../lib/proxy-headers')
      expect(RESPONSE_FORWARD_SKIP_HEADERS.has('content-encoding')).toBe(true)
      expect(RESPONSE_FORWARD_SKIP_HEADERS.has('content-length')).toBe(true)
      expect(RESPONSE_FORWARD_SKIP_HEADERS.has('transfer-encoding')).toBe(true)
    })

    test('REQUEST_FORWARD_SKIP_HEADERS does not strip content-encoding (request bodies are passed through verbatim)', async () => {
      const { REQUEST_FORWARD_SKIP_HEADERS } = await import('../lib/proxy-headers')
      expect(REQUEST_FORWARD_SKIP_HEADERS.has('content-encoding')).toBe(false)
      expect(REQUEST_FORWARD_SKIP_HEADERS.has('content-length')).toBe(false)
      // Hop-by-hop headers ARE stripped from requests too.
      expect(REQUEST_FORWARD_SKIP_HEADERS.has('host')).toBe(true)
      expect(REQUEST_FORWARD_SKIP_HEADERS.has('transfer-encoding')).toBe(true)
    })

    test('tools-proxy uses shouldSkipResponseHeader for response filtering and shouldSkipForwardedHeader for request forwarding', async () => {
      const source = await Bun.file(
        require.resolve('../routes/tools-proxy.ts'),
      ).text()

      const responseBlock = source.match(
        /const responseHeaders[\s\S]*?return new Response/,
      )
      expect(responseBlock).toBeTruthy()
      expect(responseBlock![0]).toContain('shouldSkipResponseHeader')
      expect(responseBlock![0]).not.toContain('shouldSkipForwardedHeader')

      const requestBlock = source.match(
        /const headers = new Headers\(\)[\s\S]*?const upstream/,
      )
      expect(requestBlock).toBeTruthy()
      expect(requestBlock![0]).toContain('shouldSkipForwardedHeader')
      expect(requestBlock![0]).not.toContain('shouldSkipResponseHeader')
    })

    test('simulated header filtering strips encoding headers from responses', async () => {
      const { shouldSkipResponseHeader } = await import('../lib/proxy-headers')

      // Simulate upstream response headers (what Composio actually returns)
      const upstreamHeaders = new Map([
        ['content-type', 'application/json'],
        ['content-encoding', 'gzip'],
        ['content-length', '12345'],
        ['x-request-id', 'abc-123'],
        ['transfer-encoding', 'chunked'],
      ])

      const filtered = new Map<string, string>()
      for (const [key, value] of upstreamHeaders) {
        if (!shouldSkipResponseHeader(key)) {
          filtered.set(key, value)
        }
      }

      expect(filtered.has('content-encoding')).toBe(false)
      expect(filtered.has('content-length')).toBe(false)
      expect(filtered.has('transfer-encoding')).toBe(false)
      expect(filtered.has('content-type')).toBe(true)
      expect(filtered.get('content-type')).toBe('application/json')
      expect(filtered.has('x-request-id')).toBe(true)
    })
  })

  describe('extractUpstreamPath', () => {
    function extractUpstreamPath(fullPath: string, servicePrefix: string): string {
      const idx = fullPath.indexOf(`/tools/${servicePrefix}`)
      if (idx === -1) return '/'
      return fullPath.slice(idx + `/tools/${servicePrefix}`.length) || '/'
    }

    test('extracts path after service prefix', () => {
      expect(extractUpstreamPath('/api/tools/composio/api/v3/toolkits', 'composio'))
        .toBe('/api/v3/toolkits')
      expect(extractUpstreamPath('/api/tools/serper/search', 'serper'))
        .toBe('/search')
      expect(extractUpstreamPath('/api/tools/openai/v1/embeddings', 'openai'))
        .toBe('/v1/embeddings')
    })

    test('returns / for unmatched paths', () => {
      expect(extractUpstreamPath('/something/else', 'composio')).toBe('/')
    })

    test('returns / for prefix-only paths', () => {
      expect(extractUpstreamPath('/tools/composio', 'composio')).toBe('/')
    })
  })

  describe('Auth enforcement', () => {
    test('rejects requests without a token', async () => {
      const app = await makeApp()

      const res = await app.request('/tools/composio/api/v3/toolkits')
      expect(res.status).toBe(401)
      const body = await res.json() as any
      expect(body.error).toContain('Missing proxy token')
    })

    test('rejects requests with an invalid token', async () => {
      const app = await makeApp()

      const res = await app.request('/tools/composio/api/v3/toolkits', {
        headers: { 'x-api-key': 'invalid-token' },
      })
      expect(res.status).toBe(401)
      const body = await res.json() as any
      expect(body.error).toContain('Invalid or expired')
    })
  })

  describe('Forwarding routes', () => {
    test('returns 503 when the upstream API key is not configured locally', async () => {
      const app = await makeApp()
      const token = await makeToken()

      const res = await app.request('/tools/composio/api/v3/toolkits', {
        headers: { 'x-api-key': token },
      })

      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({
        error: 'COMPOSIO_API_KEY not configured on API server',
      })
    })

    test('forwards local Composio requests with sanitized request and response headers', async () => {
      const app = await makeApp()
      const token = await makeToken()
      const calls: any[] = []
      process.env.COMPOSIO_API_KEY = 'real-composio-key'
      globalThis.fetch = (async (url: string, init: any) => {
        calls.push({ url, init })
        return new Response('ok', {
          status: 201,
          statusText: 'Created',
          headers: {
            'content-type': 'application/json',
            'content-encoding': 'gzip',
            'content-length': '123',
            'x-upstream-id': 'req-1',
          },
        })
      }) as any

      const res = await app.request('/tools/composio/api/v3/toolkits?limit=1', {
        headers: {
          'x-api-key': token,
          host: 'api.local',
          'x-custom': 'keep-me',
        },
      })

      expect(calls[0].url).toBe('https://backend.composio.dev/api/v3/toolkits?limit=1')
      expect(calls[0].init.headers.get('x-api-key')).toBe('real-composio-key')
      expect(calls[0].init.headers.get('x-custom')).toBe('keep-me')
      expect(calls[0].init.headers.get('host')).toBeNull()
      expect(res.status).toBe(201)
      expect(res.headers.get('content-encoding')).toBeNull()
      expect(res.headers.get('content-length')).toBeNull()
      expect(res.headers.get('x-upstream-id')).toBe('req-1')
    })

    test('forwards to Shogo Cloud when the desktop is cloud authed', async () => {
      const app = await makeApp()
      const token = await makeToken()
      const calls: any[] = []
      process.env.SHOGO_LOCAL_MODE = 'true'
      process.env.SHOGO_API_KEY = 'shogo-cloud-key'
      process.env.SHOGO_CLOUD_URL = 'https://cloud.example/'
      globalThis.fetch = (async (url: string, init: any) => {
        calls.push({ url, init })
        return new Response('cloud-ok', { headers: { 'x-cloud': 'yes' } })
      }) as any

      const res = await app.request('/tools/serper/search?q=agents', {
        headers: {
          authorization: `Bearer ${token}`,
          'x-original': 'present',
        },
      })

      expect(calls[0].url).toBe('https://cloud.example/api/tools/serper/search?q=agents')
      expect(calls[0].init.headers.get('Authorization')).toBe('Bearer shogo-cloud-key')
      expect(calls[0].init.headers.get('x-original')).toBe('present')
      expect(await res.text()).toBe('cloud-ok')
    })

    // Russell, 2026-10-19: tools always use the relay while we are cloud authed.
    // `AI_MODE=api-keys` only switches *model* calls to the user's own provider
    // key — there is no local Composio/Serper/social key to fall back to, so
    // turning the relay off here would answer 503 instead of saving a bill.
    test('keeps forwarding in AI_MODE=api-keys, where only model calls go direct', async () => {
      const app = await makeApp()
      const token = await makeToken()
      const calls: any[] = []
      process.env.SHOGO_LOCAL_MODE = 'true'
      process.env.SHOGO_API_KEY = 'shogo-cloud-key'
      process.env.SHOGO_CLOUD_URL = 'https://cloud.example'
      process.env.AI_MODE = 'api-keys'
      process.env.SERPER_API_KEY = 'local-serper-key'
      globalThis.fetch = (async (url: string, init: any) => {
        calls.push({ url, init })
        return Response.json({ ok: true })
      }) as any

      const res = await app.request('/tools/serper/search?q=agents', {
        headers: { authorization: `Bearer ${token}` },
      })

      expect(res.status).toBe(200)
      expect(calls[0].url).toBe('https://cloud.example/api/tools/serper/search?q=agents')
      expect(calls[0].init.headers.get('Authorization')).toBe('Bearer shogo-cloud-key')
    })

    test('does not relay to Shogo Cloud on a cloud instance or a signed-out desktop', async () => {
      process.env.SHOGO_CLOUD_URL = 'https://cloud.example'
      process.env.SERPER_API_KEY = 'local-serper-key'
      const calls: any[] = []
      globalThis.fetch = (async (url: string, init: any) => {
        calls.push({ url, init })
        return Response.json({ ok: true })
      }) as any
      const app = await makeApp()
      const token = await makeToken()

      // Cloud itself: SHOGO_API_KEY present but not a bundled local instance.
      process.env.SHOGO_API_KEY = 'shogo-cloud-key'
      await app.request('/tools/serper/search?q=agents', {
        headers: { authorization: `Bearer ${token}` },
      })
      // Signed-out desktop: bundled instance, no cloud key.
      delete process.env.SHOGO_API_KEY
      process.env.SHOGO_LOCAL_MODE = 'true'
      await app.request('/tools/serper/search?q=agents', {
        headers: { authorization: `Bearer ${token}` },
      })

      expect(calls.map((c) => c.url)).toEqual([
        'https://google.serper.dev/search?q=agents',
        'https://google.serper.dev/search?q=agents',
      ])
      expect(calls[0].init.headers.get('X-API-KEY')).toBe('local-serper-key')
    })

    test('rewrites local OpenAI embedding requests to the configured local model', async () => {
      const app = await makeApp()
      const token = await makeToken()
      const calls: any[] = []
      process.env.LOCAL_LLM_BASE_URL = 'http://localhost:11434/'
      process.env.LOCAL_EMBEDDING_MODEL = 'nomic-embed-text'
      process.env.LOCAL_EMBEDDING_DIMENSIONS = '768'
      globalThis.fetch = (async (url: string, init: any) => {
        calls.push({ url, init })
        return Response.json({ data: [] })
      }) as any

      const res = await app.request('/tools/openai/v1/embeddings', {
        method: 'POST',
        headers: {
          'x-api-key': token,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ input: 'hello', model: 'ignored' }),
      })

      expect(calls[0].url).toBe('http://localhost:11434/v1/embeddings')
      expect(JSON.parse(calls[0].init.body)).toEqual({
        input: 'hello',
        model: 'nomic-embed-text',
        dimensions: 768,
      })
      expect(res.status).toBe(200)
    })

    test('falls back to streaming request body when local embedding JSON parse fails', async () => {
      const app = await makeApp()
      const token = await makeToken()
      const calls: any[] = []
      process.env.LOCAL_LLM_BASE_URL = 'http://localhost:11434'
      process.env.LOCAL_EMBEDDING_MODEL = 'nomic-embed-text'
      globalThis.fetch = (async (url: string, init: any) => {
        calls.push({ url, init })
        return Response.json({ data: [] })
      }) as any

      const res = await app.request('/tools/openai/v1/embeddings', {
        method: 'POST',
        headers: { 'x-api-key': token },
        body: 'not-json',
      })

      expect(calls[0].url).toBe('http://localhost:11434/v1/embeddings')
      expect(calls[0].init.body).toBeDefined()
      expect(res.status).toBe(200)
    })

    test('accepts shogo_sk API keys as legacy proxy auth', async () => {
      resolveApiKeyMock.mockImplementationOnce(async () => ({
        userId: 'user-1',
        workspaceId: 'workspace-1',
      }))
      const app = await makeApp()
      process.env.SERPER_API_KEY = 'serper-key'
      globalThis.fetch = (async () => Response.json({ ok: true })) as any

      const res = await app.request('/tools/serper/search', {
        headers: { 'x-api-key': 'shogo_sk_test' },
      })

      expect(res.status).toBe(200)
    })

    test('shogo_sk_ token: resolveApiKey returns ws → projectId ws_{workspaceId}', async () => {
      resolveApiKeyMock.mockImplementation(async () => ({ workspaceId: 'w-77', userId: 'u-77' }) as any)
      process.env.OPENAI_API_KEY = 'sk-openai-real'
      const calls: any[] = []
      globalThis.fetch = (async (url: string, init: any) => {
        calls.push({ url, init })
        return Response.json({ ok: true })
      }) as any

      const app = await makeApp()
      const res = await app.request('/tools/openai/v1/embeddings', {
        method: 'POST',
        headers: { authorization: 'Bearer shogo_sk_validkey' },
        body: JSON.stringify({ model: 'text-embedding-3-small', input: 'hi' }),
      })
      expect(res.status).toBe(200)
      expect(calls[0].url).toBe('https://api.openai.com/v1/embeddings')
      expect(resolveApiKeyMock).toHaveBeenCalled()
    })

    test('shogo_sk_ token: resolveApiKey throws → catch swallows → 401', async () => {
      resolveApiKeyMock.mockImplementation(async () => {
        throw new Error('db down')
      })

      const app = await makeApp()
      const res = await app.request('/tools/serper/search', {
        headers: { authorization: 'Bearer shogo_sk_bad' },
      })
      expect(res.status).toBe(401)
      expect(await res.json()).toEqual({ error: 'Invalid or expired proxy token' })
    })

    test('OpenAI embeddings forward with Authorization: Bearer header', async () => {
      process.env.OPENAI_API_KEY = 'sk-openai-real'
      const calls: any[] = []
      globalThis.fetch = (async (url: string, init: any) => {
        calls.push({ url, init })
        return Response.json({ ok: true })
      }) as any

      const app = await makeApp()
      const token = await makeToken()
      const res = await app.request('/tools/openai/v1/embeddings', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'text-embedding-3-small', input: ['a', 'b'] }),
      })
      expect(res.status).toBe(200)
      expect(calls[0].url).toBe('https://api.openai.com/v1/embeddings')
      expect(calls[0].init.headers.get('Authorization')).toBe('Bearer sk-openai-real')
      expect(JSON.parse(calls[0].init.body)).toEqual({ model: 'text-embedding-3-small', input: ['a', 'b'] })
    })

    test('the runtime SDK\'s base-URL form (/embeddings) is forwarded to OpenAI\'s /v1/embeddings', async () => {
      process.env.OPENAI_API_KEY = 'sk-openai-real'
      const calls: any[] = []
      globalThis.fetch = (async (url: string, init: any) => {
        calls.push({ url, init })
        return Response.json({ ok: true })
      }) as any
      const app = await makeApp()
      const token = await makeToken()
      const res = await app.request('/tools/openai/embeddings', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ model: 'text-embedding-3-small', input: ['hi'], encoding_format: 'base64' }),
      })
      expect(res.status).toBe(200)
      expect(calls[0].url).toBe('https://api.openai.com/v1/embeddings')
    })

    test('OpenAI endpoints other than embeddings are refused before the key is attached', async () => {
      process.env.OPENAI_API_KEY = 'sk-openai-real'
      const calls: any[] = []
      globalThis.fetch = (async (url: string, init: any) => {
        calls.push({ url, init })
        return Response.json({ ok: true })
      }) as any
      const app = await makeApp()
      const token = await makeToken()
      const cases: Array<[string, string, unknown?]> = [
        ['POST', '/tools/openai/v1/chat/completions', { model: 'gpt-4o' }],
        ['POST', '/tools/openai/v1/responses', { model: 'gpt-4o' }],
        ['POST', '/tools/openai/v1/images/generations', { prompt: 'x' }],
        ['GET', '/tools/openai/v1/models'],
        ['GET', '/tools/openai/v1/files'],
        ['DELETE', '/tools/openai/v1/files/file-1'],
        ['POST', '/tools/openai/v1/embeddings', { model: 'gpt-4o', input: 'x' }],
      ]
      for (const [method, path, body] of cases) {
        const res = await app.request(path, {
          method,
          headers: { authorization: `Bearer ${token}` },
          body: body ? JSON.stringify(body) : undefined,
        })
        expect([400, 403]).toContain(res.status)
      }
      expect(calls).toHaveLength(0)
    })
  })

  describe('Social media lookup', () => {
    function enableSocial() {
      findProjectMock.mockImplementation(async () => ({
        settings: { socialMediaEnabled: true },
      }))
    }

    function stubProvider(overrides: Record<string, unknown> = {}) {
      const getProfile = mock(async () => ({
        providerUserId: '99',
        bio: 'hello',
        displayName: 'Nike',
      }))
      const listRecentPosts = mock(async () => ([
        {
          providerPostId: 'p1',
          url: 'https://www.tiktok.com/@nike/video/1',
          caption: 'run',
          postedAt: new Date('2026-01-02T03:04:05.000Z'),
          views: 10,
          likes: 2,
          comments: 1,
          shares: 0,
        },
      ]))
      getSocialContentProviderMock.mockImplementation(async () => ({
        name: 'ensembledata',
        getProfile,
        listRecentPosts,
        ...overrides,
      }))
      return { getProfile, listRecentPosts }
    }

    test('rejects requests without a token', async () => {
      const app = await makeApp()
      const res = await app.request('/tools/social/tiktok/profile', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ handle: 'nike' }),
      })
      expect(res.status).toBe(401)
    })

    test('returns 403 when the project has social media switched off', async () => {
      findProjectMock.mockImplementation(async () => ({ settings: {} }))
      stubProvider()
      const app = await makeApp()
      const token = await makeToken()
      const res = await app.request('/tools/social/tiktok/profile', {
        method: 'POST',
        headers: { 'x-api-key': token, 'content-type': 'application/json' },
        body: JSON.stringify({ handle: 'nike' }),
      })
      expect(res.status).toBe(403)
      expect(getSocialContentProviderMock).not.toHaveBeenCalled()
    })

    test('returns 403 when that platform is switched off', async () => {
      findProjectMock.mockImplementation(async () => ({
        settings: { socialMediaEnabled: true, socialInstagramEnabled: false },
      }))
      stubProvider()
      const app = await makeApp()
      const token = await makeToken()
      const res = await app.request('/tools/social/instagram/posts', {
        method: 'POST',
        headers: { 'x-api-key': token, 'content-type': 'application/json' },
        body: JSON.stringify({ handle: '@nike' }),
      })
      expect(res.status).toBe(403)
      expect((await res.json() as any).error).toContain('instagram')
      expect(getSocialContentProviderMock).not.toHaveBeenCalled()
    })

    test('returns a profile and serializes post timestamps as ISO strings', async () => {
      enableSocial()
      const { getProfile, listRecentPosts } = stubProvider()
      const app = await makeApp()
      const token = await makeToken()

      const profile = await app.request('/tools/social/tiktok/profile', {
        method: 'POST',
        headers: { 'x-api-key': token, 'content-type': 'application/json' },
        body: JSON.stringify({ handle: '@Nike' }),
      })
      expect(profile.status).toBe(200)
      expect(await profile.json()).toEqual({
        platform: 'tiktok',
        handle: 'Nike',
        providerUserId: '99',
        bio: 'hello',
        displayName: 'Nike',
      })
      expect(getProfile).toHaveBeenCalledWith('tiktok', 'Nike', expect.any(Object))

      const posts = await app.request('/tools/social/tiktok/posts', {
        method: 'POST',
        headers: { 'x-api-key': token, 'content-type': 'application/json' },
        body: JSON.stringify({ handle: 'nike', limit: 999 }),
      })
      expect(posts.status).toBe(200)
      const body = await posts.json() as any
      expect(body.posts[0].postedAt).toBe('2026-01-02T03:04:05.000Z')
      expect(listRecentPosts).toHaveBeenCalledWith('tiktok', 'nike', 50, expect.any(Object))
    })

    test('maps provider errors onto HTTP status codes', async () => {
      enableSocial()
      const cases: Array<[string, number]> = [
        ['not_found', 404],
        ['rate_limited', 429],
        ['not_configured', 503],
        ['bad_credentials', 503],
        ['upstream', 502],
      ]
      const app = await makeApp()
      const token = await makeToken()
      for (const [code, status] of cases) {
        getSocialContentProviderMock.mockImplementation(async () => ({
          name: 'ensembledata',
          getProfile: async () => {
            throw new SocialProviderErrorMock(code, `failed: ${code}`)
          },
          listRecentPosts: async () => [],
        }))
        const res = await app.request('/tools/social/instagram/profile', {
          method: 'POST',
          headers: { 'x-api-key': token, 'content-type': 'application/json' },
          body: JSON.stringify({ handle: 'nike' }),
        })
        expect(res.status).toBe(status)
        expect((await res.json() as any).code).toBe(code)
      }
    })

    test('charges a TikTok posts lookup for ceil(limit/10) units', async () => {
      enableSocial()
      stubProvider()
      const { calculateSocialLookupCost, socialLookupUnits } = await import('../lib/usage-cost')
      const app = await makeApp()
      const token = await makeToken()
      const res = await app.request('/tools/social/tiktok/posts', {
        method: 'POST',
        headers: { 'x-api-key': token, 'content-type': 'application/json' },
        body: JSON.stringify({ handle: 'nike', limit: 25 }),
      })
      expect(res.status).toBe(200)
      const units = socialLookupUnits('tiktok', 'posts', 25)
      const { rawUsd, billedUsd } = calculateSocialLookupCost(units)
      expect(units).toBe(3)
      expect(consumeUsageMock).toHaveBeenCalledWith({
        workspaceId: 'workspace-1',
        projectId: 'project-1',
        memberId: 'user-1',
        actionType: 'social_media_lookup',
        rawUsd,
        billedUsd,
        actionMetadata: { platform: 'tiktok', op: 'posts', limit: 25, units },
      })
    })

    test('charges an Instagram posts lookup for the profile plus both feeds', async () => {
      enableSocial()
      stubProvider()
      const { calculateSocialLookupCost, socialLookupUnits } = await import('../lib/usage-cost')
      const app = await makeApp()
      const token = await makeToken()
      const res = await app.request('/tools/social/instagram/posts', {
        method: 'POST',
        headers: { 'x-api-key': token, 'content-type': 'application/json' },
        body: JSON.stringify({ handle: 'nike', limit: 25 }),
      })
      expect(res.status).toBe(200)
      const units = socialLookupUnits('instagram', 'posts', 25)
      const { rawUsd, billedUsd } = calculateSocialLookupCost(units)
      expect(units).toBe(16)
      expect(consumeUsageMock).toHaveBeenCalledWith(expect.objectContaining({
        actionType: 'social_media_lookup',
        rawUsd,
        billedUsd,
        actionMetadata: { platform: 'instagram', op: 'posts', limit: 25, units },
      }))
    })

    test('does not charge when the provider fails', async () => {
      enableSocial()
      getSocialContentProviderMock.mockImplementation(async () => ({
        name: 'ensembledata',
        getProfile: async () => {
          throw new SocialProviderErrorMock('not_found', 'missing')
        },
        listRecentPosts: async () => [],
      }))
      const app = await makeApp()
      const token = await makeToken()
      const res = await app.request('/tools/social/tiktok/profile', {
        method: 'POST',
        headers: { 'x-api-key': token, 'content-type': 'application/json' },
        body: JSON.stringify({ handle: 'nike' }),
      })
      expect(res.status).toBe(404)
      expect(consumeUsageMock).not.toHaveBeenCalled()
    })

    test('returns 402 and skips the provider when the workspace has no balance', async () => {
      enableSocial()
      stubProvider()
      checkUsageBalanceMock.mockImplementation(async () => ({ ok: false, reason: 'usage_limit_reached' }))
      const app = await makeApp()
      const token = await makeToken()
      const res = await app.request('/tools/social/tiktok/profile', {
        method: 'POST',
        headers: { 'x-api-key': token, 'content-type': 'application/json' },
        body: JSON.stringify({ handle: 'nike' }),
      })
      expect(res.status).toBe(402)
      expect(await res.json()).toEqual({
        error: {
          message: "You've reached your usage limit.",
          type: 'billing_error',
          code: 'usage_limit_reached',
        },
      })
      expect(getSocialContentProviderMock).not.toHaveBeenCalled()
      expect(consumeUsageMock).not.toHaveBeenCalled()
    })

    test('bills a workspace API key to that workspace with no project id', async () => {
      stubProvider()
      resolveApiKeyMock.mockImplementation(async () => ({
        workspaceId: 'workspace-billed',
        userId: 'user-billed',
        kind: 'workspace',
        deviceId: null,
      }))
      const app = await makeApp()
      const res = await app.request('/tools/social/tiktok/profile', {
        method: 'POST',
        headers: { 'x-api-key': 'shogo_sk_test', 'content-type': 'application/json' },
        body: JSON.stringify({ handle: 'nike' }),
      })
      expect(res.status).toBe(200)
      expect(checkUsageBalanceMock).toHaveBeenCalledWith('workspace-billed')
      expect(findProjectMock).not.toHaveBeenCalled()
      expect(consumeUsageMock).toHaveBeenCalledWith(expect.objectContaining({
        workspaceId: 'workspace-billed',
        projectId: null,
        memberId: 'user-billed',
        actionType: 'social_media_lookup',
        actionMetadata: expect.objectContaining({ platform: 'tiktok', op: 'profile', units: 1 }),
      }))
    })

    test('forwards to Shogo Cloud after the local capability check passes', async () => {
      enableSocial()
      stubProvider()
      process.env.SHOGO_LOCAL_MODE = 'true'
      process.env.SHOGO_API_KEY = 'shogo-cloud-key'
      process.env.SHOGO_CLOUD_URL = 'https://cloud.example'
      const calls: any[] = []
      globalThis.fetch = (async (url: string, init: any) => {
        calls.push({ url, init })
        return Response.json({ ok: true, forwarded: true })
      }) as any

      const app = await makeApp()
      const token = await makeToken()
      const res = await app.request('/tools/social/tiktok/profile', {
        method: 'POST',
        headers: { 'x-api-key': token, 'content-type': 'application/json' },
        body: JSON.stringify({ handle: '@nike', limit: 5 }),
      })

      expect(res.status).toBe(200)
      expect(calls[0].url).toBe('https://cloud.example/api/tools/social/tiktok/profile')
      expect(calls[0].init.headers.get('Authorization')).toBe('Bearer shogo-cloud-key')
      const forwardedBody = await new Response(calls[0].init.body).text()
      expect(JSON.parse(forwardedBody)).toEqual({ handle: 'nike', limit: 5 })
      expect(getSocialContentProviderMock).not.toHaveBeenCalled()
      expect(checkUsageBalanceMock).not.toHaveBeenCalled()
      expect(consumeUsageMock).not.toHaveBeenCalled()
    })
  })

  describe('Composio scoping', () => {
    const ME = 'shogo_user-1_workspace-1'
    const ME_PROJECT = 'shogo_user-1_workspace-1_project-1'
    const OTHER_PROJECT_SAME_WS = 'shogo_user-1_workspace-1_project-2'
    const OTHER_TENANT = 'shogo_user-9_workspace-9'
    const OTHER_TENANT_PROJECT = 'shogo_user-9_workspace-9_project-9'

    function recordUpstream(responses: Record<string, unknown> = {}) {
      const calls: Array<{ url: string; init: any }> = []
      globalThis.fetch = (async (url: string, init: any) => {
        calls.push({ url, init })
        for (const [needle, body] of Object.entries(responses)) {
          if (url.includes(needle)) return Response.json(body)
        }
        return Response.json({ ok: true })
      }) as any
      return calls
    }

    async function send(token: string, method: string, path: string, body?: unknown) {
      const app = await makeApp()
      return app.request(path, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    }

    test('connected-account listing is limited to the caller\'s own Composio ids', async () => {
      process.env.COMPOSIO_API_KEY = 'real-composio-key'
      const calls = recordUpstream()
      const token = await makeToken()

      const mine = await send(token, 'GET', `/tools/composio/api/v3.1/connected_accounts?toolkit_slugs=gmail&user_ids=${ME}%2C${ME_PROJECT}`)
      expect(mine.status).toBe(200)
      const forwarded = new URL(calls[0].url)
      expect(forwarded.searchParams.get('user_ids')).toBe(`${ME},${ME_PROJECT}`)
      expect(forwarded.searchParams.get('toolkit_slugs')).toBe('gmail')

      const unfiltered = await send(token, 'GET', '/tools/composio/api/v3/connected_accounts?limit=100')
      expect(unfiltered.status).toBe(400)
      const otherTenant = await send(token, 'GET', `/tools/composio/api/v3.1/connected_accounts?user_ids=${ME},${OTHER_TENANT}`)
      expect(otherTenant.status).toBe(403)
      const otherProject = await send(token, 'GET', `/tools/composio/api/v3.1/connected_accounts?user_ids=${OTHER_PROJECT_SAME_WS}`)
      expect(otherProject.status).toBe(403)
      const aliasFilter = await send(token, 'GET', `/tools/composio/api/v3.1/connected_accounts?user_ids=${ME}&entity_id=${OTHER_TENANT}`)
      expect(aliasFilter.status).toBe(400)
      expect(calls).toHaveLength(1)
    })

    test('tool execution only runs as the caller\'s own Composio id and connected accounts', async () => {
      process.env.COMPOSIO_API_KEY = 'real-composio-key'
      const calls = recordUpstream({
        '/connected_accounts/ca_mine': { user_id: ME },
        '/connected_accounts/ca_theirs': { user_id: OTHER_TENANT },
      })
      const token = await makeToken()
      const path = '/tools/composio/api/v3.1/tools/execute/GMAIL_SEND_EMAIL'

      expect((await send(token, 'POST', path, { user_id: ME, arguments: {}, version: 'latest' })).status).toBe(200)
      expect(JSON.parse(calls[0].init.body)).toEqual({ user_id: ME, arguments: {}, version: 'latest' })
      expect((await send(token, 'POST', path, { user_id: OTHER_TENANT, arguments: {} })).status).toBe(403)
      expect((await send(token, 'POST', path, { user_id: OTHER_TENANT_PROJECT, arguments: {} })).status).toBe(403)
      expect((await send(token, 'POST', path, { arguments: {} })).status).toBe(403)
      expect((await send(token, 'POST', path, { user_id: ME, entity_id: OTHER_TENANT, arguments: {} })).status).toBe(400)

      const before = calls.length
      expect((await send(token, 'POST', path, { user_id: ME, connected_account_id: 'ca_theirs', arguments: {} })).status).toBe(403)
      expect(calls.slice(before).every((c) => !c.url.includes('/tools/execute/'))).toBe(true)
      expect((await send(token, 'POST', path, { user_id: ME, connected_account_id: 'ca_mine', arguments: {} })).status).toBe(200)
    })

    test('Tool Router sessions and connect links are tied to the caller\'s Composio id', async () => {
      process.env.COMPOSIO_API_KEY = 'real-composio-key'
      const calls = recordUpstream({
        '/tool_router/session/trs_mine': { config: { user_id: ME } },
        '/tool_router/session/trs_theirs': { config: { user_id: OTHER_TENANT } },
      })
      const token = await makeToken()

      expect((await send(token, 'POST', '/tools/composio/api/v3.1/tool_router/session', { user_id: ME, manage_connections: true })).status).toBe(200)
      expect((await send(token, 'POST', '/tools/composio/api/v3.1/tool_router/session', { user_id: OTHER_TENANT })).status).toBe(403)
      expect((await send(token, 'POST', '/tools/composio/api/v3.1/tool_router/session/trs_mine/link', { toolkit: 'gmail', callback_url: 'https://cb' })).status).toBe(200)
      expect((await send(token, 'POST', '/tools/composio/api/v3.1/tool_router/session/trs_theirs/link', { toolkit: 'gmail' })).status).toBe(403)
      expect(calls.filter((c) => c.init.method === 'POST')).toHaveLength(2)
    })

    test('catalog reads pass; every other Composio endpoint is refused', async () => {
      process.env.COMPOSIO_API_KEY = 'real-composio-key'
      const calls = recordUpstream()
      const token = await makeToken()

      for (const path of [
        '/tools/composio/api/v3.1/toolkits',
        '/tools/composio/api/v3/tools?toolkit_slug=gmail&limit=100',
        '/tools/composio/api/v3.1/tools/GMAIL_SEND_EMAIL?toolkit_versions=latest',
      ]) {
        expect((await send(token, 'GET', path)).status).toBe(200)
      }
      expect((await send(token, 'POST', '/tools/composio/api/v3.1/files/upload/request', { filename: 'a.txt' })).status).toBe(200)
      const allowedCalls = calls.length

      for (const [method, path] of [
        ['GET', '/tools/composio/api/v3.1/connected_accounts/ca_theirs'],
        ['DELETE', '/tools/composio/api/v3.1/connected_accounts/ca_theirs'],
        ['PATCH', '/tools/composio/api/v3.1/connected_accounts/ca_theirs'],
        ['POST', '/tools/composio/api/v3.1/connected_accounts'],
        ['GET', '/tools/composio/api/v3.1/auth_configs'],
        ['POST', '/tools/composio/api/v3.1/tool_router/session/trs_theirs/execute'],
        ['POST', '/tools/composio/api/v3.1/tools/execute/proxy'],
        ['GET', '/tools/composio/api/v1/connectedAccounts'],
        ['GET', '/tools/composio/api/v3.1/triggers'],
      ] as const) {
        const res = await send(token, method, path, method === 'GET' ? undefined : {})
        expect([400, 403]).toContain(res.status)
      }
      expect(calls).toHaveLength(allowedCalls)
    })

    test('workspace API keys may use any project in their own workspace, never another workspace', async () => {
      resolveApiKeyMock.mockImplementation(async () => ({ workspaceId: 'w-77', userId: 'u-77' }) as any)
      process.env.COMPOSIO_API_KEY = 'real-composio-key'
      recordUpstream()
      const path = '/tools/composio/api/v3.1/tools/execute/GMAIL_SEND_EMAIL'
      const key = 'shogo_sk_validkey'

      expect((await send(key, 'POST', path, { user_id: 'shogo_u-77_w-77', arguments: {} })).status).toBe(200)
      expect((await send(key, 'POST', path, { user_id: 'shogo_u-77_w-77_p-77', arguments: {} })).status).toBe(200)
      expect((await send(key, 'POST', path, { user_id: 'shogo_u-77_p-77', arguments: {} })).status).toBe(200)
      expect((await send(key, 'POST', path, { user_id: 'shogo_u-77_w-77_project-1', arguments: {} })).status).toBe(403)
      expect((await send(key, 'POST', path, { user_id: 'shogo_u-77_workspace-1', arguments: {} })).status).toBe(403)
    })

    test('Serper only forwards its search types', async () => {
      process.env.SERPER_API_KEY = 'serper-key'
      const calls = recordUpstream()
      const token = await makeToken()
      expect((await send(token, 'POST', '/tools/serper/news', { q: 'agents' })).status).toBe(200)
      expect((await send(token, 'GET', '/tools/serper/account')).status).toBe(403)
      expect([403, 404]).toContain((await send(token, 'POST', '/tools/serper/../account', {})).status)
      expect(calls).toHaveLength(1)
    })
  })
})
