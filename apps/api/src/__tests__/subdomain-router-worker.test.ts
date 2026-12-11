/**
 * The subdomain-router Worker lives inline in Terraform. These tests render
 * its script from main.tf and drive it with a mocked fetch + KV to pin the
 * custom-domain routing for Knative-backed apps: a custom domain runs the
 * Worker in the Cloudflare-for-SaaS zone, where a resolveOverride to the
 * publish zone's Kourier record does not apply and 522s, so those requests
 * keep the custom host and override DNS to the SaaS zone's Kourier record.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const MAIN_TF = resolve(import.meta.dir, '../../../../terraform/modules/publish-hosting-oci/main.tf')

async function loadWorker() {
  const tf = readFileSync(MAIN_TF, 'utf8')
  const start = tf.indexOf('content = <<-JS\n')
  const end = tf.indexOf('\n  JS\n', start)
  const js = tf
    .slice(start + 'content = <<-JS\n'.length, end)
    .replaceAll("'${var.publish_domain}'", "'shogo.one'")
    .replaceAll("'${local.par_base_url}'", "'https://objectstorage.example/p/x/n/ns/b/bucket/o'")
    .replaceAll('$${', '${')
  const dir = mkdtempSync(join(tmpdir(), 'subdomain-router-'))
  const file = join(dir, 'worker.mjs')
  writeFileSync(file, js)
  try {
    return (await import(file)).default as { fetch(req: Request, env: unknown): Promise<Response> }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

type Call = { url: string; init?: { cf?: { resolveOverride?: string } } }
const realFetch = globalThis.fetch
let calls: Call[] = []

function mockFetch() {
  calls = []
  globalThis.fetch = (async (req: Request | string, init?: Call['init']) => {
    const url = typeof req === 'string' ? req : req.url
    calls.push({ url, init })
    return new Response('ok', { status: 200 })
  }) as unknown as typeof fetch
}

afterEach(() => {
  globalThis.fetch = realFetch
})

const kv = (m: Record<string, string>) => ({ get: async (k: string) => m[k] ?? null })
const env = {
  CUSTOM_DOMAINS: kv({ 'acme.example': '{"s":"acme","c":"acme.example"}' }),
  SERVER_BACKED: kv({ acme: 'knative' }),
  KOURIER_ORIGIN: 'http://kourier-us.shogo.one',
  CUSTOM_DOMAINS_KOURIER_ORIGIN: 'http://kourier-us.shogo.online',
}

describe('subdomain-router worker: knative backend', () => {
  test('custom-domain wake probes its own host via the SaaS-zone Kourier record', async () => {
    const worker = await loadWorker()
    mockFetch()
    const res = await worker.fetch(new Request('https://acme.example/__shogo/wake'), env)
    expect(await res.json()).toEqual({ ready: true })
    expect(calls[0].url).toBe('https://acme.example/ready')
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-us.shogo.online')
  })

  test('custom-domain /api keeps its own host and overrides DNS to the SaaS-zone Kourier record', async () => {
    const worker = await loadWorker()
    mockFetch()
    await worker.fetch(new Request('https://acme.example/api/schedule?x=1'), env)
    expect(calls[0].url).toBe('https://acme.example/api/schedule?x=1')
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-us.shogo.online')
  })

  test('custom-domain wake reports not ready when the SaaS-zone origin is unbound', async () => {
    const worker = await loadWorker()
    mockFetch()
    const res = await worker.fetch(
      new Request('https://acme.example/__shogo/wake'),
      { ...env, CUSTOM_DOMAINS_KOURIER_ORIGIN: undefined },
    )
    expect(await res.json()).toEqual({ ready: false })
    expect(calls).toHaveLength(0)
  })

  test('custom-domain navigation serves the site once the platform reports ready', async () => {
    const worker = await loadWorker()
    mockFetch()
    const res = await worker.fetch(new Request('https://acme.example/', { headers: { accept: 'text/html' } }), env)
    expect(calls[0].url).toBe('https://acme.example/ready')
    expect(await res.text()).not.toContain('Waking')
  })

  test('platform host keeps the same-zone Kourier resolveOverride', async () => {
    const worker = await loadWorker()
    mockFetch()
    await worker.fetch(new Request('https://acme.shogo.one/api/schedule'), env)
    expect(calls[0].url).toBe('https://acme.shogo.one/api/schedule')
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-us.shogo.one')

    mockFetch()
    await worker.fetch(new Request('https://acme.shogo.one/__shogo/wake'), env)
    expect(calls[0].url).toBe('https://acme.shogo.one/ready')
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-us.shogo.one')
  })
})

/**
 * SHO-588: a Knative app's ksvc + DomainMappings live in its workspace's home
 * region, so the SERVER_BACKED value carries that region (`knative:eu`) and the
 * Worker must resolve it to that region's Kourier. Before this, every Knative
 * app got the one default (US) Kourier and EU apps 404'd on `/api/*`.
 */
describe('subdomain-router worker: region-stamped knative backend', () => {
  // Two regions in the publish zone, two in the custom-domains (SaaS) zone, and
  // the pre-SHO-588 single default that un-stamped entries still use.
  const regionalEnv = {
    ...env,
    SERVER_BACKED: kv({ acme: 'knative:eu', kif: 'knative:us', legacy: 'knative', one: '1', mars: 'knative:mars' }),
    CUSTOM_DOMAINS: kv({
      'acme.example': '{"s":"acme","c":"acme.example"}',
      'kif.example': '{"s":"kif","c":"kif.example"}',
    }),
    KOURIER_ORIGINS: JSON.stringify({
      us: 'http://kourier-us.shogo.one',
      eu: 'http://kourier-eu.shogo.one',
    }),
    CUSTOM_DOMAINS_KOURIER_ORIGINS: JSON.stringify({
      us: 'http://kourier-us.shogo.online',
      eu: 'http://kourier-eu.shogo.online',
    }),
  }

  test('knative:eu on the publish zone resolves to the EU anchor for /api/* and the wake probe', async () => {
    const worker = await loadWorker()

    mockFetch()
    await worker.fetch(new Request('https://acme.shogo.one/api/schedule'), regionalEnv)
    expect(calls[0].url).toBe('https://acme.shogo.one/api/schedule')
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-eu.shogo.one')

    // The wake probe must use the same host as the proxy: one region lookup, so
    // a cold EU app can actually report ready (acceptance 4).
    mockFetch()
    await worker.fetch(new Request('https://acme.shogo.one/__shogo/wake'), regionalEnv)
    expect(calls[0].url).toBe('https://acme.shogo.one/ready')
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-eu.shogo.one')
  })

  test('knative:us still resolves to the US anchor', async () => {
    const worker = await loadWorker()
    mockFetch()
    await worker.fetch(new Request('https://kif.shogo.one/api/leads'), regionalEnv)
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-us.shogo.one')
  })

  test('knative:eu on a custom host uses the EU anchor from the custom-domains map', async () => {
    const worker = await loadWorker()

    mockFetch()
    await worker.fetch(new Request('https://acme.example/api/schedule'), regionalEnv)
    expect(calls[0].url).toBe('https://acme.example/api/schedule')
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-eu.shogo.online')

    mockFetch()
    await worker.fetch(new Request('https://acme.example/__shogo/wake'), regionalEnv)
    expect(calls[0].url).toBe('https://acme.example/ready')
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-eu.shogo.online')
  })

  test('bare knative and the legacy `1` keep using the single default origin', async () => {
    const worker = await loadWorker()

    mockFetch()
    await worker.fetch(new Request('https://legacy.shogo.one/api/schedule'), regionalEnv)
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-us.shogo.one')

    mockFetch()
    await worker.fetch(new Request('https://one.shogo.one/api/schedule'), regionalEnv)
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-us.shogo.one')
  })

  test('a region code the map does not know falls back to the default origin', async () => {
    const worker = await loadWorker()
    mockFetch()
    await worker.fetch(new Request('https://mars.shogo.one/api/schedule'), regionalEnv)
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-us.shogo.one')
  })

  test('an un-stamped app in an env with no regional map keeps working', async () => {
    const worker = await loadWorker()
    mockFetch()
    await worker.fetch(
      new Request('https://acme.shogo.one/api/schedule'),
      { ...regionalEnv, SERVER_BACKED: kv({ acme: 'knative' }), KOURIER_ORIGINS: undefined },
    )
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-us.shogo.one')
  })

  test('knative:eu is never sent to the metal proxy when API_PUBLISHED_ORIGIN is bound', async () => {
    const worker = await loadWorker()
    mockFetch()
    await worker.fetch(
      new Request('https://acme.shogo.one/api/schedule'),
      { ...regionalEnv, API_PUBLISHED_ORIGIN: 'https://studio.shogo.ai' },
    )
    // Not the API published proxy…
    expect(calls[0].url).toBe('https://acme.shogo.one/api/schedule')
    expect(calls[0].url).not.toContain('/api/published/')
    // …the EU Kourier.
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-eu.shogo.one')
  })

  test('metal keeps going to the API published proxy, with or without a region suffix', async () => {
    const worker = await loadWorker()
    mockFetch()
    await worker.fetch(
      new Request('https://acme.shogo.one/api/schedule'),
      { ...regionalEnv, SERVER_BACKED: kv({ acme: 'metal:eu' }), API_PUBLISHED_ORIGIN: 'https://studio.shogo.ai' },
    )
    expect(calls[0].url).toBe('https://studio.shogo.ai/api/published/acme/api/schedule')
    expect(calls[0].init?.cf?.resolveOverride).toBeUndefined()
  })
})

/**
 * SHO-670: a published site whose owner's wallet refuses the hosting charge is
 * replaced at the edge by a "paused, billing" page once the unpaid stretch
 * outlives the grace period. The API writes `paused:<subdomain>` = `billing`
 * into the SERVER_BACKED namespace; the Worker answers 503 before it wakes,
 * proxies, or serves anything — for a platform subdomain and for a custom
 * hostname alike (a custom host resolves to the subdomain first).
 */
describe('subdomain-router worker: refused-wallet pause', () => {
  const pausedEnv = {
    ...env,
    SERVER_BACKED: kv({ acme: 'knative', 'paused:acme': 'billing' }),
  }

  test('a platform subdomain serves the paused page instead of the app', async () => {
    const worker = await loadWorker()
    mockFetch()
    const res = await worker.fetch(new Request('https://acme.shogo.one/', { headers: { accept: 'text/html' } }), pausedEnv)
    expect(res.status).toBe(503)
    expect(res.headers.get('content-type')).toContain('text/html')
    expect(res.headers.get('retry-after')).toBe('300')
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = await res.text()
    expect(body).toContain('This site is paused')
    expect(body).toContain('billing needs attention')
    // Nothing was woken or proxied: the page replaces the app at the edge.
    expect(calls).toHaveLength(0)
  })

  test('/api/* answers JSON { error: site_paused } with the reason', async () => {
    const worker = await loadWorker()
    mockFetch()
    const res = await worker.fetch(new Request('https://acme.shogo.one/api/schedule'), pausedEnv)
    expect(res.status).toBe(503)
    expect(res.headers.get('content-type')).toContain('application/json')
    expect(await res.json()).toEqual({ error: 'site_paused', reason: 'billing' })
    expect(calls).toHaveLength(0)
  })

  test('a custom hostname is paused through its subdomain', async () => {
    const worker = await loadWorker()
    mockFetch()
    const res = await worker.fetch(
      new Request('https://acme.example/api/schedule'),
      pausedEnv,
    )
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'site_paused', reason: 'billing' })
    expect(calls).toHaveLength(0)
  })

  test('no marker means the site is served exactly as before', async () => {
    const worker = await loadWorker()
    mockFetch()
    const res = await worker.fetch(new Request('https://acme.shogo.one/api/schedule'), env)
    expect(res.status).toBe(200)
    expect(calls[0].url).toBe('https://acme.shogo.one/api/schedule')
  })

  test('a missing SERVER_BACKED binding fails open: the app still serves', async () => {
    const worker = await loadWorker()
    mockFetch()
    const res = await worker.fetch(
      new Request('https://acme.shogo.one/api/schedule'),
      { ...env, SERVER_BACKED: undefined },
    )
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1)
  })
})

/**
 * SHO-696 §E: a `custom` project runs its OWN server and declares the paths that
 * reach it (`routes:<subdomain>` = { routes, notFound }). The Worker must proxy
 * exactly those paths, keep every other path static, and answer a real miss with
 * the build's 404 page — while a site with no `routes:` key keeps routing only
 * `/api/*`.
 */
describe('subdomain-router worker: declared routes of a custom project', () => {
  const API = 'https://studio.shogo.ai'

  /** Like mockFetch(), but the test decides each url's status and body. */
  function mockFetchWith(handler: (url: string) => { status: number; body?: string }) {
    mockFetch()
    const record = globalThis.fetch as unknown as (req: Request | string, init?: Call['init']) => Promise<Response>
    calls = []
    globalThis.fetch = (async (req: Request | string, init?: Call['init']) => {
      const url = typeof req === 'string' ? req : req.url
      calls.push({ url, init })
      // A server-backed document request probes the wake endpoint first; answer
      // it ready so the request falls through to what this test is about.
      if (url.includes('/wake')) return new Response('{"ready":true}', { status: 200 })
      const { status, body } = handler(url)
      return new Response(body ?? '', { status })
    }) as unknown as typeof fetch
    return record
  }

  const customEnv = (kvMap: Record<string, string | null>, extra: Record<string, unknown> = {}) => ({
    KOURIER_ORIGIN: 'http://kourier-us.shogo.one',
    API_PUBLISHED_ORIGIN: API,
    SERVER_BACKED: kv(kvMap as Record<string, string>),
    CUSTOM_DOMAINS: undefined,
    ...extra,
  })

  const routesValue = JSON.stringify({
    routes: ['/signin', '/share/*', '/ingest/*'],
    notFound: '/404.html',
  })

  test('a declared non-/api route is proxied to the metal published endpoint', async () => {
    const worker = await loadWorker()
    mockFetchWith(() => ({ status: 302, body: 'redirect' }))
    const env = customEnv({ acme: 'metal', 'routes:acme': routesValue })

    const res = await worker.fetch(new Request('https://acme.shogo.one/signin'), env)
    expect(res.status).toBe(302)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe(`${API}/api/published/acme/signin`)
  })

  test('a declared /* prefix covers the path itself and everything below it', async () => {
    const worker = await loadWorker()
    mockFetchWith(() => ({ status: 200, body: 'share page' }))
    const env = customEnv({ acme: 'metal', 'routes:acme': routesValue })

    for (const path of ['/share', '/share/c/123']) {
      calls = []
      const res = await worker.fetch(new Request(`https://acme.shogo.one${path}`), env)
      expect(res.status).toBe(200)
      expect(calls[0].url).toBe(`${API}/api/published/acme${path}`)
    }
  })

  test('a path the project did not declare stays static, even under /api', async () => {
    const worker = await loadWorker()
    mockFetchWith((url) => (url.endsWith('/api/me') ? { status: 404 } : { status: 200, body: '<html>page</html>' }))
    const env = customEnv({ acme: 'metal', 'routes:acme': routesValue })

    const res = await worker.fetch(new Request('https://acme.shogo.one/api/me'), env)
    expect(res.status).toBe(404)
    expect(calls.some((c) => c.url.includes('/api/published/') && !c.url.includes('/wake'))).toBe(false)

    calls = []
    const page = await worker.fetch(new Request('https://acme.shogo.one/about', { headers: { accept: 'text/html' } }), env)
    expect(page.status).toBe(200)
    // Only the wake probe is allowed to reach the API; the page comes from OCI.
    expect(calls.filter((c) => !c.url.includes('/wake')).every((c) => !c.url.includes('/api/published/'))).toBe(true)
  })

  test('an unknown document is answered with the build\u2019s 404 page and status 404, not the SPA index', async () => {
    const worker = await loadWorker()
    mockFetchWith((url) => {
      if (url.endsWith('/nope')) return { status: 404 }
      // A folder probe for a folder that does not exist: OCI 404s the object.
      if (url.endsWith('/nope/index.html')) return { status: 404 }
      if (url.endsWith('/404.html')) return { status: 200, body: '<html>missing page</html>' }
      return { status: 200, body: '<html>spa</html>' }
    })
    const env = customEnv({ acme: 'metal', 'routes:acme': routesValue })

    const res = await worker.fetch(new Request('https://acme.shogo.one/nope', { headers: { accept: 'text/html' } }), env)
    expect(res.status).toBe(404)
    expect(await res.text()).toBe('<html>missing page</html>')
    // The site's own 404 page answered it; the SPA root index was never used.
    expect(calls.some((c) => c.url.endsWith('/acme/index.html'))).toBe(false)
  })

  test('a declared route is never woken-and-served as a document: the proxy wins', async () => {
    const worker = await loadWorker()
    mockFetchWith((url) => {
      if (url.includes('/wake')) return { status: 200, body: '{"ready":false}' }
      return { status: 200, body: 'from the server' }
    })
    const env = customEnv({ acme: 'metal', 'routes:acme': routesValue })

    const res = await worker.fetch(new Request('https://acme.shogo.one/signin', { headers: { accept: 'text/html' } }), env)
    expect(await res.text()).toBe('from the server')
    expect(calls[0].url).toBe(`${API}/api/published/acme/signin`)
  })

  test('a declared route on a knative site keeps the published host and overrides DNS', async () => {
    const worker = await loadWorker()
    mockFetchWith(() => ({ status: 200, body: 'knative' }))
    const env = customEnv({ acme: 'knative', 'routes:acme': routesValue })

    const res = await worker.fetch(new Request('https://acme.shogo.one/signin'), env)
    expect(res.status).toBe(200)
    expect(calls[0].url).toBe('https://acme.shogo.one/signin')
    expect(calls[0].init?.cf?.resolveOverride).toBe('kourier-us.shogo.one')
  })

  test('no routes key: only /api/* is dynamic, exactly as before', async () => {
    const worker = await loadWorker()
    mockFetchWith(() => ({ status: 200, body: 'ok' }))
    const env = customEnv({ acme: 'metal' })

    await worker.fetch(new Request('https://acme.shogo.one/api/me'), env)
    expect(calls[0].url).toBe(`${API}/api/published/acme/api/me`)

    calls = []
    const res = await worker.fetch(new Request('https://acme.shogo.one/signin', { headers: { accept: 'text/html' } }), env)
    expect(res.status).toBe(200)
    expect(calls.some((c) => c.url.includes('/api/published/') && !c.url.includes('/wake'))).toBe(false)
  })

  test('a site that declares /* still never exposes the runtime control plane', async () => {
    const worker = await loadWorker()
    mockFetchWith(() => ({ status: 200, body: 'ok' }))
    const env = customEnv({
      acme: 'metal',
      'routes:acme': JSON.stringify({ routes: ['/*'], notFound: '/404.html' }),
    })

    for (const path of ['/agent/dist-files', '/agent/publish-artifact', '/agent/server-info', '/diagnostics']) {
      calls = []
      const res = await worker.fetch(new Request(`https://acme.shogo.one${path}`), env)
      expect(res.status).toBe(200)
      // Answered from the static site, not from the pod's runtime.
      expect(calls.some((c) => c.url.includes('/api/published/') && !c.url.includes('/wake'))).toBe(false)
    }

    // Everything outside the reserved prefix is still the site's own server.
    calls = []
    await worker.fetch(new Request('https://acme.shogo.one/signin'), env)
    expect(calls[0].url).toBe(`${API}/api/published/acme/signin`)
  })
})

/**
 * SHO-707 §B: a multi-page static build stores `<folder>/index.html` for every
 * page, and Object Storage has no directory index — so `/library/` and every
 * lesson page 404'd on `learn-shogo.shogo.one` while `/` worked. Cloudflare
 * Pages (what these sites are moving from) serves `/library/` from that object
 * and 308s `/library` to `/library/`; the Worker has to do both, or the published
 * site cannot match the one it replaces.
 */
describe('subdomain-router worker: multi-page folder URLs', () => {
  const OCI = 'https://objectstorage.example/p/x/n/ns/b/bucket/o'

  /** Serve exactly these objects; everything else 404s (as OCI does). */
  function serveObjects(objects: Record<string, string>) {
    calls = []
    globalThis.fetch = (async (req: Request | string, init?: Call['init']) => {
      const url = typeof req === 'string' ? req : req.url
      calls.push({ url, init })
      if (url.includes('/wake')) return new Response('{"ready":true}', { status: 200 })
      const path = url.slice(url.indexOf('/acme/'))
      if (path in objects) return new Response(objects[path], { status: 200 })
      return new Response('not found', { status: 404 })
    }) as unknown as typeof fetch
  }

  const siteEnv = {
    KOURIER_ORIGIN: 'http://kourier-us.shogo.one',
    API_PUBLISHED_ORIGIN: 'https://studio.shogo.ai',
    // Metal: the proxied URL names the API, so a test can tell a declared route
    // from a static object without relying on the DNS override.
    SERVER_BACKED: kv({ acme: 'metal', 'routes:acme': JSON.stringify({ routes: ['/signin', '/ingest/*'], notFound: '/404.html' }) }),
    CUSTOM_DOMAINS: undefined,
  }
  const objects = {
    '/acme/index.html': '<html>home</html>',
    '/acme/library/index.html': '<html>library</html>',
    '/acme/library/algebra.html': '<html>algebra</html>',
    '/acme/a.css': 'body{}',
    '/acme/404.html': '<html>missing</html>',
  }

  test('/library/ is served by the folder\u2019s index.html object', async () => {
    const worker = await loadWorker()
    serveObjects(objects)

    const res = await worker.fetch(new Request('https://acme.shogo.one/library/', { headers: { accept: 'text/html' } }), siteEnv)

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<html>library</html>')
    expect(calls.some((c) => c.url === `${OCI}/acme/library/index.html`)).toBe(true)
  })

  test('/library 308s to /library/ when the folder has an index, keeping the query', async () => {
    const worker = await loadWorker()
    serveObjects(objects)

    const res = await worker.fetch(
      new Request('https://acme.shogo.one/library?ref=nav', { headers: { accept: 'text/html' } }),
      siteEnv,
    )

    expect(res.status).toBe(308)
    expect(res.headers.get('location')).toBe('/library/?ref=nav')
  })

  test('a folder-looking path with no index is still a miss (404 page, no redirect)', async () => {
    const worker = await loadWorker()
    serveObjects(objects)

    const res = await worker.fetch(new Request('https://acme.shogo.one/nope', { headers: { accept: 'text/html' } }), siteEnv)

    expect(res.status).toBe(404)
    expect(res.headers.get('location')).toBeNull()
    expect(await res.text()).toBe('<html>missing</html>')
  })

  test('a file path is fetched as-is: no index.html, no redirect', async () => {
    const worker = await loadWorker()
    serveObjects(objects)

    const res = await worker.fetch(new Request('https://acme.shogo.one/a.css'), siteEnv)

    expect(res.status).toBe(200)
    expect(calls.some((c) => c.url === `${OCI}/acme/a.css`)).toBe(true)
    expect(calls.some((c) => c.url.endsWith('/a.css/index.html'))).toBe(false)
  })

  test('the site root is unchanged', async () => {
    const worker = await loadWorker()
    serveObjects(objects)

    const res = await worker.fetch(new Request('https://acme.shogo.one/', { headers: { accept: 'text/html' } }), siteEnv)

    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<html>home</html>')
  })

  test('a path the site\u2019s own server declares is never rewritten to an index object', async () => {
    const worker = await loadWorker()
    serveObjects(objects)

    await worker.fetch(new Request('https://acme.shogo.one/signin/', { headers: { accept: 'text/html' } }), siteEnv)

    // Proxied to the app, not looked up in the bucket.
    expect(calls[0].url).toBe('https://studio.shogo.ai/api/published/acme/signin/')
    expect(calls.some((c) => c.url.includes('index.html'))).toBe(false)
  })

  test('a custom domain follows the same folder rules', async () => {
    const worker = await loadWorker()
    serveObjects(objects)
    const customSiteEnv = {
      ...siteEnv,
      CUSTOM_DOMAINS: kv({ 'learn.example': '{"s":"acme","c":"learn.example"}' }),
    }

    const res = await worker.fetch(
      new Request('https://learn.example/library/', { headers: { accept: 'text/html' } }),
      customSiteEnv,
    )
    expect(res.status).toBe(200)
    expect(await res.text()).toBe('<html>library</html>')
    expect(calls.some((c) => c.url === `${OCI}/acme/library/index.html`)).toBe(true)
  })
})

/**
 * SHO-707 §B: the metal branch stamped `X-Forwarded-Host` with
 * `<subdomain>.shogo.one` even on a custom domain, so once `learn.shogo.ai`
 * pointed here a sign-in on that domain would bounce the visitor to the platform
 * subdomain. The host the visitor used must survive the hop.
 */
describe('subdomain-router worker: X-Forwarded-Host follows the visitor\u2019s host', () => {
  function captureProxyFetch() {
    const reqs: Request[] = []
    calls = []
    globalThis.fetch = (async (req: Request | string, init?: Call['init']) => {
      const url = typeof req === 'string' ? req : req.url
      calls.push({ url, init })
      if (req instanceof Request) reqs.push(req)
      if (url.includes('/wake')) return new Response('{"ready":true}', { status: 200 })
      return new Response('ok', { status: 200 })
    }) as unknown as typeof fetch
    return reqs
  }

  const metalEnv = {
    KOURIER_ORIGIN: 'http://kourier-us.shogo.one',
    API_PUBLISHED_ORIGIN: 'https://studio.shogo.ai',
    SERVER_BACKED: kv({ acme: 'metal' }),
    CUSTOM_DOMAINS: kv({ 'learn.example': '{"s":"acme","c":"learn.example"}' }),
  }

  test('a custom domain forwards its own host, not the platform subdomain', async () => {
    const worker = await loadWorker()
    const reqs = captureProxyFetch()

    await worker.fetch(new Request('https://learn.example/api/me'), metalEnv)

    const proxied = reqs.find((r) => r.url.includes('/api/published/'))!
    expect(proxied.headers.get('x-forwarded-host')).toBe('learn.example')
    expect(proxied.headers.get('x-forwarded-proto')).toBe('https')
  })

  test('a platform subdomain keeps `<sub>.shogo.one`', async () => {
    const worker = await loadWorker()
    const reqs = captureProxyFetch()

    await worker.fetch(new Request('https://acme.shogo.one/api/me'), metalEnv)

    const proxied = reqs.find((r) => r.url.includes('/api/published/'))!
    expect(proxied.headers.get('x-forwarded-host')).toBe('acme.shogo.one')
  })
})
