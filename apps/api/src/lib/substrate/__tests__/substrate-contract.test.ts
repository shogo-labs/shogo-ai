// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Shared ProjectSubstrate contract — the parity proof.
 *
 * This is the "reuse the Knative tests" requirement made concrete: the SAME
 * behavioral suite runs against BOTH the KnativeSubstrate (backed by a fake
 * KnativeProjectManager, mirroring the assertions in knative-project-manager
 * tests) and the MetalSubstrate (backed by a fake MetalWarmPoolController). If a
 * case passes for one and not the other, metal is not at parity.
 *
 * Each case builds a fresh backend + spies so tests are isolated. The special
 * project ids are shared vocabulary:
 *   'p1'    → a healthy, ready project
 *   'gone'  → a project with no runtime
 *   'fails' → a backend that fails to wake (never throws out of wake())
 */

import { describe, expect, it } from 'bun:test'
import type { ProjectSubstrate } from '../types'
import { MetalSubstrate, type MetalBackend, type ServerBackedKv } from '../metal-substrate'
import { KnativeSubstrate, type KnativeBackend } from '../knative-substrate'

interface Spies {
  stopped: string[]
  destroyed: string[]
  resized: string[]
  /** Runtimes provisioned by publish() (serverBacked only creates a runtime). */
  published: string[]
  /** Runtimes torn down by unpublish(). */
  unpublished: string[]
  /** always-on flips: `${subdomain}:${on}`. */
  alwaysOn: string[]
  /** The source sha each published runtime was booted with (SHO-736 §C). */
  commitSha: string[]
  /** Edge KV state: subdomain → backend value ('knative'|'metal') or absent. */
  kv: Map<string, string>
}

interface Case {
  name: string
  supportsResize: boolean
  make(): { substrate: ProjectSubstrate; spies: Spies }
}

/** A fake edge KV shared by both substrate fakes. */
function makeKv(kv: Map<string, string>): ServerBackedKv {
  return {
    async setServerBackedFlag(subdomain, backend = 'knative') {
      kv.set(subdomain, backend)
      return true
    },
    async clearServerBackedFlag(subdomain) {
      kv.delete(subdomain)
      return true
    },
  }
}

const metalCase: Case = {
  name: 'metal',
  supportsResize: true,
  make() {
    const stopped: string[] = []
    const destroyed: string[] = []
    const resized: string[] = []
    const published: string[] = []
    const unpublished: string[] = []
    const alwaysOn: string[] = []
    const commitSha: string[] = []
    const kv = new Map<string, string>()
    // Lifecycle calls address the `ws:proj:<id>` runtime key; the shared
    // vocabulary is in bare project ids (key mapping is asserted separately).
    const bare = (key: string) => key.replace(/^ws:proj:/, '')
    const backend: MetalBackend = {
      async getMetalProjectUrl(id) {
        if (id === 'fails') throw new Error('no live metal host')
        return `http://metal/${id}`
      },
      async getProjectStatus(key) {
        const id = bare(key)
        if (id === 'gone') return { exists: false, ready: false, replicas: 0 }
        return { exists: true, ready: true, replicas: 1, url: `http://metal/${id}` }
      },
      async stopProject(key) {
        stopped.push(bare(key))
        return { suspended: true, busy: false }
      },
      async destroyProject(key) {
        destroyed.push(bare(key))
      },
      async resizeProject(key) {
        resized.push(bare(key))
      },
      async listProjects() {
        return [{ projectId: 'p1', ready: true, url: 'http://metal/p1', host: 'dal-1', region: 'us' }]
      },
      async getMetalPublishedUrl(id, subdomain, opts) {
        if (id === 'fails') throw new Error('no live metal host')
        published.push(id)
        if (opts?.commitSha) commitSha.push(opts.commitSha)
        return { url: `http://metal/published/${subdomain}`, hostId: 'dal-1', region: 'us' }
      },
      async destroyPublished(id) {
        unpublished.push(id)
      },
      async getPublishedStatus() {
        return { exists: true, ready: true }
      },
      async setPublishedAlwaysOn(_id, subdomain, on) {
        alwaysOn.push(`${subdomain}:${on}`)
      },
      async backupProjectSource() {
        return { saved: [], failed: [], unreachable: [] }
      },
      async refreshPublished() {
        return { found: false, ok: false }
      },
    }
    return {
      substrate: new MetalSubstrate(backend, makeKv(kv)),
      spies: { stopped, destroyed, resized, published, unpublished, alwaysOn, commitSha, kv },
    }
  },
}

const knativeCase: Case = {
  name: 'knative',
  supportsResize: true,
  make() {
    const stopped: string[] = []
    const destroyed: string[] = []
    const published: string[] = []
    const unpublished: string[] = []
    const alwaysOn: string[] = []
    const commitSha: string[] = []
    const kv = new Map<string, string>()
    const backend: KnativeBackend = {
      async getStatus(id) {
        if (id === 'gone') return { exists: false, ready: false, url: null, replicas: 0 }
        return { exists: true, ready: true, url: `http://knative/${id}`, replicas: 1 }
      },
      async deleteProject(id) {
        destroyed.push(id)
      },
      async scaleProject(id, replicas) {
        if (replicas === 0) stopped.push(id)
      },
      async patchProjectResources() {
        /* recorded by the resize case below */
      },
      async listAllServices() {
        return [{ projectId: 'p1', name: 'project-p1', status: { ready: true, url: 'http://knative/p1', replicas: 1 } }]
      },
      async createPublishedService(id) {
        published.push(id)
        return `http://knative/published-${id}`
      },
      async createPublishedServerService(id, _subdomain, opts) {
        published.push(id)
        if (opts?.commitSha) commitSha.push(opts.commitSha)
        return `http://knative/published-${id}`
      },
      async createPublishedDomainMapping() {
        /* no-op */
      },
      async deletePublishedService(id) {
        unpublished.push(id)
      },
      async deletePublishedDomainMapping() {
        /* no-op */
      },
      async setPublishedMinScale(_id, minScale) {
        alwaysOn.push(`minScale:${minScale}`)
      },
      async healthCheckPublished(id) {
        return id !== 'fails'
      },
      async getPublishedCreatedRevision() {
        return 'published-p1-00001'
      },
      async waitForPublishedRevisionReady(_id, opts) {
        return opts.revisionName === 'fails'
          ? { ready: false as const, reason: 'published-p1-00002 exited with ExitCode137' }
          : { ready: true as const }
      },
    }
    const resolve = async (id: string) => {
      if (id === 'fails') throw new Error('cold-start failed')
      return `http://knative/${id}`
    }
    return {
      substrate: new KnativeSubstrate(backend, resolve, makeKv(kv)),
      spies: { stopped, destroyed, resized: [], published, unpublished, alwaysOn, commitSha, kv },
    }
  },
}

for (const c of [metalCase, knativeCase]) {
  describe(`ProjectSubstrate contract: ${c.name}`, () => {
    it('exposes its kind', () => {
      const { substrate } = c.make()
      expect(substrate.kind).toBe(c.name as any)
    })

    it('resolveUrl returns a url for a ready project', async () => {
      const { substrate } = c.make()
      const { url } = await substrate.resolveUrl('p1')
      expect(url).toContain('p1')
    })

    it('getStatus reports exists/ready/replicas for a live project', async () => {
      const { substrate } = c.make()
      const status = await substrate.getStatus('p1')
      expect(status.exists).toBe(true)
      expect(status.ready).toBe(true)
      expect(status.replicas).toBe(1)
    })

    it('getStatus reports a missing project as not existing', async () => {
      const { substrate } = c.make()
      const status = await substrate.getStatus('gone')
      expect(status.exists).toBe(false)
      expect(status.replicas).toBe(0)
    })

    it('wake returns ready + url when the backend is up', async () => {
      const { substrate } = c.make()
      const r = await substrate.wake('p1')
      expect(r.ready).toBe(true)
      expect(r.url).toContain('p1')
    })

    it('wake NEVER throws — returns ready:false when the backend fails', async () => {
      const { substrate } = c.make()
      const r = await substrate.wake('fails')
      expect(r.ready).toBe(false)
      expect(r.url).toBeUndefined()
    })

    it('stop suspends/scales-to-zero the project', async () => {
      const { substrate, spies } = c.make()
      await substrate.stop('p1')
      expect(spies.stopped).toContain('p1')
    })

    it('destroy tears the runtime down', async () => {
      const { substrate, spies } = c.make()
      await substrate.destroy('p1')
      expect(spies.destroyed).toContain('p1')
    })

    it('listAll returns runtime summaries', async () => {
      const { substrate } = c.make()
      const all = await substrate.listAll()
      expect(all.length).toBeGreaterThan(0)
      expect(all[0].projectId).toBe('p1')
      expect(all[0].ready).toBe(true)
    })

    it(`resize is ${c.supportsResize ? 'supported' : 'not implemented'}`, async () => {
      const { substrate } = c.make()
      if (c.supportsResize) {
        expect(typeof substrate.resize).toBe('function')
        await substrate.resize!('p1', { cpu: '2', memory: '4Gi' })
      } else {
        expect(substrate.resize).toBeUndefined()
      }
    })

    // --- publishing surface parity -----------------------------------------

    it('publish(server-backed) provisions a runtime + flags the edge', async () => {
      const { substrate, spies } = c.make()
      const r = await substrate.publish('p1', { subdomain: 'my-site', serverBacked: true })
      expect(r.serverBacked).toBe(true)
      expect(r.substrate).toBe(c.name as any)
      expect(spies.published).toContain('p1')
      // Edge KV flags the subdomain as server-backed (value is substrate-specific).
      expect(spies.kv.get('my-site')).toBeTruthy()
    })

    // SHO-736 §C: whichever substrate hosts the published site, the runtime it
    // boots must be stamped with the sha of the source this publish wrote — the
    // pod compares it with what it hydrated and refuses readiness on a mismatch.
    it('publish(server-backed) stamps the source sha on the runtime it boots', async () => {
      const { substrate, spies } = c.make()
      const sha = 'a'.repeat(40)
      await substrate.publish('p1', { subdomain: 'my-site', serverBacked: true, sourceSha: sha })
      expect(spies.commitSha).toEqual([sha])
    })

    it('publish(static) provisions NO runtime and clears the edge flag', async () => {
      const { substrate, spies } = c.make()
      const r = await substrate.publish('p1', { subdomain: 'my-site', serverBacked: false })
      expect(r.serverBacked).toBe(false)
      expect(spies.published).not.toContain('p1')
      expect(spies.kv.has('my-site')).toBe(false)
    })

    it('unpublish tears down the runtime + clears the edge flag', async () => {
      const { substrate, spies } = c.make()
      await substrate.publish('p1', { subdomain: 'my-site', serverBacked: true })
      await substrate.unpublish('p1', 'my-site')
      expect(spies.unpublished).toContain('p1')
      expect(spies.kv.has('my-site')).toBe(false)
    })

    it('wakePublished returns ready when the published backend is up', async () => {
      const { substrate } = c.make()
      const r = await substrate.wakePublished('p1', 'my-site')
      expect(r.ready).toBe(true)
    })

    it('wakePublished NEVER throws — ready:false when the backend fails', async () => {
      const { substrate } = c.make()
      const r = await substrate.wakePublished('fails', 'my-site')
      expect(r.ready).toBe(false)
    })

    it('setPublishedAlwaysOn flips the live runtime', async () => {
      const { substrate, spies } = c.make()
      await substrate.setPublishedAlwaysOn('p1', 'my-site', true)
      expect(spies.alwaysOn.length).toBeGreaterThan(0)
    })
  })
}

// Regression: MetalSubstrate used to pass the bare project id to the host, so
// stop/status/resize missed the real `ws:proj:<id>` runtime (the user "stop"
// route replied "suspended" while the VM kept running).
describe('MetalSubstrate addresses the anchored workspace runtime key', () => {
  function recordingBackend() {
    const calls: Array<[string, string]> = []
    const backend: MetalBackend = {
      async getMetalProjectUrl(id) { return `http://metal/${id}` },
      async getProjectStatus(id) { calls.push(['status', id]); return { exists: true, ready: true, replicas: 1 } },
      async stopProject(id) { calls.push(['stop', id]); return { suspended: true, busy: false } },
      async destroyProject(id) { calls.push(['destroy', id]) },
      async resizeProject(id) { calls.push(['resize', id]) },
      async listProjects() { return [] },
      async getMetalPublishedUrl(_id, subdomain) { return { url: `http://metal/published/${subdomain}` } },
      async destroyPublished() {},
      async getPublishedStatus() { return { exists: true, ready: true } },
      async setPublishedAlwaysOn() {},
      async backupProjectSource() { return { saved: [], failed: [], unreachable: [] } },
      async refreshPublished() { return { found: false, ok: false } },
    }
    return { calls, substrate: new MetalSubstrate(backend, makeKv(new Map())) }
  }

  it('stop, getStatus and resize target ws:proj:<id>', async () => {
    const { calls, substrate } = recordingBackend()
    await substrate.stop('p1')
    await substrate.getStatus('p1')
    await substrate.resize('p1', { minScale: 1 })
    expect(calls).toEqual([
      ['stop', 'ws:proj:p1'],
      ['status', 'ws:proj:p1'],
      ['resize', 'ws:proj:p1'],
    ])
  })

  it('destroy targets both ws:proj:<id> and the legacy bare key', async () => {
    const { calls, substrate } = recordingBackend()
    await substrate.destroy('p1')
    expect(calls.map(([, id]) => id).sort()).toEqual(['p1', 'ws:proj:p1'])
  })
})

describe('MetalSubstrate refuses a second environment (SHO-308 §8)', () => {
  it('throws staging_requires_knative instead of re-pointing production\'s VM', async () => {
    const { substrate, spies } = metalCase.make()
    await expect(
      substrate.publish('p1', { subdomain: 'my-site--staging', serverBacked: true, environment: 'staging' }),
    ).rejects.toThrow(/not supported on the metal substrate/)
    // The failure must happen before anything touches the running VM.
    expect(spies.published).toHaveLength(0)
  })

  it('keeps publishing production on metal', async () => {
    const { substrate } = metalCase.make()
    const res = await substrate.publish('p1', { subdomain: 'my-site', serverBacked: true, environment: 'production' })
    expect(res.substrate).toBe('metal')
  })
})

describe('MetalSubstrate.discardPublishedRuntime', () => {
  it('destroys the published VM and keeps the edge routing to metal', async () => {
    const { substrate, spies } = metalCase.make()
    await substrate.publish('p1', { subdomain: 'my-site', serverBacked: true })
    await (substrate as MetalSubstrate).discardPublishedRuntime('p1', 'my-site')
    expect(spies.unpublished).toEqual(['p1'])
    expect(spies.kv.get('my-site')).toBe('metal')
  })
})

// Regression coverage for the metal wake-path always-on bug: `wakePublished`
// used to call `getMetalPublishedUrl(projectId, subdomain)` WITHOUT the
// caller's `alwaysOn`, unlike `publish()` a few lines above it in the same
// file — so resuming a suspended always-on published VM via a visitor wake
// (the wake-on-visit loading page) could silently clear the host reaper's
// idle-suspend exemption for a paid "always on" perk. `publish()` already had
// a passing assertion for this; this locks down the `wakePublished` side too.
describe('MetalSubstrate.wakePublished forwards alwaysOn (regression)', () => {
  it('passes alwaysOn:true through to getMetalPublishedUrl when the caller says the site is always-on', async () => {
    const calls: Array<{ id: string; subdomain: string; opts?: { alwaysOn?: boolean } }> = []
    const backend: MetalBackend = {
      async getMetalProjectUrl(id) { return `http://metal/${id}` },
      async getProjectStatus() { return { exists: true, ready: true, replicas: 1 } },
      async stopProject() { return { suspended: true, busy: false } },
      async destroyProject() {},
      async resizeProject() {},
      async listProjects() { return [] },
      async getMetalPublishedUrl(id, subdomain, opts) {
        calls.push({ id, subdomain, opts })
        return { url: `http://metal/published/${subdomain}` }
      },
      async destroyPublished() {},
      async getPublishedStatus() { return { exists: true, ready: true } },
      async setPublishedAlwaysOn() {},
    }
    const substrate = new MetalSubstrate(backend, makeKv(new Map()))

    await substrate.wakePublished('p1', 'my-site', { alwaysOn: true })
    expect(calls[0]?.opts?.alwaysOn).toBe(true)

    await substrate.wakePublished('p1', 'my-site', { alwaysOn: false })
    expect(calls[1]?.opts?.alwaysOn).toBe(false)

    // No opts at all (defensive default) must NOT silently claim always-on.
    await substrate.wakePublished('p1', 'my-site')
    expect(calls[2]?.opts?.alwaysOn).toBeUndefined()
  })
})
