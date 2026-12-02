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
