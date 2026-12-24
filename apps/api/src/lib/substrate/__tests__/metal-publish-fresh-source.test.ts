// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * A metal published microVM boots from `{projectId}/project-src.tar.gz`. A
 * running editing runtime only wrote that archive when it suspended, and a
 * running published VM was never restarted, so a publish kept serving older
 * code while its deployment row named the new commit. `publish()` must write
 * the source backup and retire the running published VM before it resolves one.
 */

import { describe, expect, it } from 'bun:test'
import { MetalSubstrate, PublishedSourceStaleError, type MetalBackend, type ServerBackedKv } from '../metal-substrate'

type Backup = Awaited<ReturnType<MetalBackend['backupProjectSource']>>
type Refresh = Awaited<ReturnType<MetalBackend['refreshPublished']>>

function harness(opts: { backup?: Backup; refresh?: Refresh } = {}) {
  const calls: string[] = []
  /** Options the published runtime was booted with — i.e. what the pod is stamped with. */
  const bootOpts: Array<{ alwaysOn?: boolean; commitSha?: string } | undefined> = []
  /** Options the host's source write was asked for — which environment it belongs to. */
  const backupOpts: Array<{ publishedTag?: string; environment?: 'production' | 'staging' } | undefined> = []
  const backend: MetalBackend = {
    async getMetalProjectUrl(id) { return `http://metal/${id}` },
    async getProjectStatus() { return { exists: true, ready: true, replicas: 1 } },
    async stopProject() { return { suspended: true, busy: false } },
    async destroyProject() {},
    async resizeProject() { return [] },
    async resizeWorkspaceRuntime() { return [] },
    async listProjects() { return [] },
    async getMetalPublishedUrl(id, subdomain, bootOptsArg) {
      calls.push(`boot:${id}`)
      bootOpts.push(bootOptsArg)
      return { url: `http://metal/published/${subdomain}` }
    },
    async destroyPublished() {},
    async getPublishedStatus() { return { exists: true, ready: true } },
    async setPublishedAlwaysOn() {},
    async backupProjectSource(id, backupOptsArg) {
      calls.push(`backup:${id}`)
      backupOpts.push(backupOptsArg)
      return opts.backup ?? { saved: [`ws:proj:${id}`], failed: [], unreachable: [] }
    },
    async refreshPublished(id) {
      calls.push(`refresh:${id}`)
      return opts.refresh ?? { found: true, ok: true, hostId: 'dal-1' }
    },
  }
  const kvStore = new Map<string, string>()
  /** Declared-route writes: `[subdomain, routes, notFound]`. */
  const routeWrites: Array<[string, string[], string | null | undefined]> = []
  const kv: ServerBackedKv = {
    async setServerBackedFlag(subdomain, b) { kvStore.set(subdomain, b ?? 'knative'); return true },
    // Mirrors the real helper: the flag and the declared routes go together.
    async clearServerBackedFlag(subdomain) { kvStore.delete(subdomain); kvStore.delete(`routes:${subdomain}`); return true },
    async setPublishedRoutes(subdomain, routes, notFound) {
      routeWrites.push([subdomain, routes, notFound])
      kvStore.set(`routes:${subdomain}`, JSON.stringify({ routes, ...(notFound ? { notFound } : {}) }))
      return true
    },
  }
  return { calls, bootOpts, backupOpts, kvStore, routeWrites, substrate: new MetalSubstrate(backend, kv) }
}

describe('MetalSubstrate.publish boots the code being published', () => {
  it('writes the source backup, then retires the running published VM, then boots it', async () => {
    const { calls, backupOpts, substrate } = harness()
    const res = await substrate.publish('p1', { subdomain: 'funnels', serverBacked: true })
    expect(res.serverBacked).toBe(true)
    expect(calls).toEqual(['backup:p1', 'refresh:p1', 'boot:p1'])
    // This substrate keeps ONE published runtime per project and refuses
    // `staging`, so the source it writes is production's — and it must say so,
    // or the host has no prefix to write under (SHO-737 §A).
    expect(backupOpts).toEqual([{ environment: 'production' }])
  })

  it('refuses when the running editing runtime could not write its source', async () => {
    const { calls, kvStore, substrate } = harness({
      backup: { saved: [], failed: [{ hostId: 'dal-1', runtimeKey: 'ws:proj:p1', reason: 'source quarantined' }], unreachable: [] },
    })
    const err = await substrate.publish('p1', { subdomain: 'funnels', serverBacked: true }).catch((e) => e)
    expect(err).toBeInstanceOf(PublishedSourceStaleError)
    expect(String(err.message)).toContain('source quarantined')
    expect(calls).toEqual(['backup:p1'])
    expect(kvStore.size).toBe(0)
  })

  it('refuses when the running published VM could not be restarted on the new code', async () => {
    const { calls, substrate } = harness({
      refresh: { found: true, ok: false, hostId: 'dal-1', report: { steps: [{ step: 'published-data', ok: false, detail: 'export failed' }] } },
    })
    const err = await substrate.publish('p1', { subdomain: 'funnels', serverBacked: true }).catch((e) => e)
    expect(err).toBeInstanceOf(PublishedSourceStaleError)
    expect(String(err.message)).toContain('published-data: export failed')
    expect(calls).toEqual(['backup:p1', 'refresh:p1'])
  })

  it('boots normally when nothing was running (no published VM, no live editing runtime)', async () => {
    const { calls, substrate } = harness({
      backup: { saved: [], failed: [], unreachable: [{ hostId: 'old-1', reason: 'host agent predates /backup-source' }] },
      refresh: { found: false, ok: false },
    })
    await substrate.publish('p1', { subdomain: 'funnels', serverBacked: true })
    expect(calls).toEqual(['backup:p1', 'refresh:p1', 'boot:p1'])
  })

  /**
   * SHO-736 §A: the publish route now writes the source itself — it has to, to
   * stamp it and read it back before the roll. The substrate must not pack the
   * same repo a second time (a metal-edited project would export its whole tree
   * twice per publish), and must still retire the running VM.
   */
  it('does not re-export the source when the publish already wrote and verified it', async () => {
    const { calls, bootOpts, substrate } = harness()
    await substrate.publish('p1', { subdomain: 'funnels', serverBacked: true, sourceSha: 'a'.repeat(40) })
    expect(calls).toEqual(['refresh:p1', 'boot:p1'])
    // ...but the sha it wrote is what the pod is stamped with, so the pod can
    // prove it hydrated this source rather than an older copy (SHO-736 §C).
    expect(bootOpts).toEqual([{ alwaysOn: undefined, commitSha: 'a'.repeat(40) }])
  })

  it('stamps no commit when nothing wrote a source (an older caller)', async () => {
    const { bootOpts, substrate } = harness()
    await substrate.publish('p1', { subdomain: 'funnels', serverBacked: true })
    expect(bootOpts).toEqual([{ alwaysOn: undefined }])
  })

  it('a static publish touches neither the source backup nor the published VM', async () => {
    const { calls, substrate } = harness()
    await substrate.publish('p1', { subdomain: 'funnels', serverBacked: false })
    expect(calls).toEqual([])
  })
})

/**
 * SHO-696 §D: a `custom` project's own server declares its routes; the publish
 * hands them to the edge so those paths (not only `/api/*`) reach the backend.
 */
describe('MetalSubstrate.publish writes the declared routes', () => {
  it('writes routes + notFound next to the server-backed flag', async () => {
    const { kvStore, routeWrites, substrate } = harness()
    await substrate.publish('p1', {
      subdomain: 'learn',
      serverBacked: true,
      routes: ['/api/*', '/signin', '/share/*'],
      notFound: '/404.html',
    })
    expect(kvStore.get('learn')).toBe('metal')
    expect(routeWrites).toEqual([['learn', ['/api/*', '/signin', '/share/*'], '/404.html']])
    expect(JSON.parse(kvStore.get('routes:learn')!)).toEqual({
      routes: ['/api/*', '/signin', '/share/*'],
      notFound: '/404.html',
    })
  })

  it('writes no routes key for an app that declares none (a plain Shogo app)', async () => {
    const { kvStore, routeWrites, substrate } = harness()
    await substrate.publish('p1', { subdomain: 'app', serverBacked: true })
    expect(routeWrites).toEqual([])
    expect([...kvStore.keys()]).toEqual(['app'])
  })

  it('a static publish clears the flag and the routes entry', async () => {
    const { kvStore, substrate } = harness()
    kvStore.set('learn', 'metal')
    kvStore.set('routes:learn', '{"routes":["/signin"]}')
    await substrate.publish('p1', { subdomain: 'learn', serverBacked: false })
    expect(kvStore.size).toBe(0)
  })
})
