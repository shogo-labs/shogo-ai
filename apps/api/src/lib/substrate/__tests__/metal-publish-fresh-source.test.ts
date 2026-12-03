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
  const backend: MetalBackend = {
    async getMetalProjectUrl(id) { return `http://metal/${id}` },
    async getProjectStatus() { return { exists: true, ready: true, replicas: 1 } },
    async stopProject() { return { suspended: true, busy: false } },
    async destroyProject() {},
    async resizeProject() { return [] },
    async resizeWorkspaceRuntime() { return [] },
    async listProjects() { return [] },
    async getMetalPublishedUrl(id, subdomain) {
      calls.push(`boot:${id}`)
      return { url: `http://metal/published/${subdomain}` }
    },
    async destroyPublished() {},
    async getPublishedStatus() { return { exists: true, ready: true } },
    async setPublishedAlwaysOn() {},
    async backupProjectSource(id) {
      calls.push(`backup:${id}`)
      return opts.backup ?? { saved: [`ws:proj:${id}`], failed: [], unreachable: [] }
    },
    async refreshPublished(id) {
      calls.push(`refresh:${id}`)
      return opts.refresh ?? { found: true, ok: true, hostId: 'dal-1' }
    },
  }
  const kvStore = new Map<string, string>()
  const kv: ServerBackedKv = {
    async setServerBackedFlag(subdomain, b) { kvStore.set(subdomain, b ?? 'knative'); return true },
    async clearServerBackedFlag(subdomain) { kvStore.delete(subdomain); return true },
  }
  return { calls, kvStore, substrate: new MetalSubstrate(backend, kv) }
}

describe('MetalSubstrate.publish boots the code being published', () => {
  it('writes the source backup, then retires the running published VM, then boots it', async () => {
    const { calls, substrate } = harness()
    const res = await substrate.publish('p1', { subdomain: 'funnels', serverBacked: true })
    expect(res.serverBacked).toBe(true)
    expect(calls).toEqual(['backup:p1', 'refresh:p1', 'boot:p1'])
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

  it('a static publish touches neither the source backup nor the published VM', async () => {
    const { calls, substrate } = harness()
    await substrate.publish('p1', { subdomain: 'funnels', serverBacked: false })
    expect(calls).toEqual([])
  })
})
