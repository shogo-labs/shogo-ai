// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// SHO-736 §A/§C, keyed per environment by SHO-737 §A — the source a published
// pod boots is written and verified BEFORE the revision rolls, under the
// prefix of the environment that is publishing.
//
// A metal guest holds no S3 credentials, so its `git-flush` can neither persist
// the repo nor snapshot the archive: it only warns. Three consecutive revisions
// of one project therefore booted the same hours-old archive while every
// deployment row named the new commit. These cases drive the step that replaced
// that warning: write from the substrate hosting the EDITING runtime, stamp the
// sha, read it back, and refuse instead of rolling when any of it did not land.

import { afterEach, describe, expect, it } from 'bun:test'
import {
  preparePublishedSource,
  PublishedSourceStaleError,
  type PreparePublishedSourceInput,
} from '../published-source'

const ENVIRONMENT = 'production'
const STAMP = `p1/published/${ENVIRONMENT}/project-src.sha`
const ARCHIVE = `p1/published/${ENVIRONMENT}/project-src.tar.gz`
const EDITING_ARCHIVE = 'p1/project-src.tar.gz'

/** An in-memory stamp object, plus the order of the writes it saw. */
function fakeStamp(opts: { readBack?: string | null } = {}) {
  const objects = new Map<string, string>()
  const order: string[] = []
  return {
    order,
    objects,
    stamp: {
      write: async (key: string, sha: string) => {
        order.push('stamp-write')
        objects.set(key, opts.readBack === undefined ? sha : (opts.readBack as string))
      },
      read: async (key: string) => {
        order.push('stamp-read')
        return objects.get(key) ?? null
      },
    },
  }
}

function input(overrides: Partial<PreparePublishedSourceInput> = {}): PreparePublishedSourceInput {
  return {
    projectId: 'p1',
    environment: ENVIRONMENT,
    commitSha: 'editing-head',
    editingSubstrate: 'metal',
    publishedTag: 'published/my-site',
    serverBacked: true,
    // No S3 in tests: the archive copy is stubbed by the cases that assert it.
    archive: { copy: async () => {} },
    ...overrides,
  }
}

afterEach(() => {
  delete process.env.S3_WORKSPACES_BUCKET
})

describe('preparePublishedSource', () => {
  it('asks the METAL host for the source, stamps what it wrote, and reads it back', async () => {
    const seen: Array<{ projectId: string; publishedTag: string; environment: string; editingSubstrate: string }> = []
    const { stamp, objects } = fakeStamp()

    const result = await preparePublishedSource(
      input({
        stamp,
        writeSource: async (args) => {
          seen.push(args)
          return { repos: [{ written: true, sha: 'source-sha' }], failed: [] }
        },
      }),
    )

    // The host is asked for the repo at the tag the pod checks out.
    expect(seen).toEqual([
      { projectId: 'p1', publishedTag: 'published/my-site', environment: ENVIRONMENT, editingSubstrate: 'metal' },
    ])
    // The stamp is the sha of the SOURCE, not of the editing commit: that is what
    // the pod can prove it restored.
    expect(result.sourceSha).toBe('source-sha')
    expect(result.stampKey).toBe(STAMP)
    expect(objects.get(STAMP)).toBe('source-sha')
    // The stamp lives under the publishing environment's prefix: per project, a
    // staging publish rewrote the stamp production's pod verifies (SHO-737 §A).
    expect(result.stampKey.startsWith(`p1/published/${ENVIRONMENT}/`)).toBe(true)
  })

  it("gives the environment its own copy of the source archive", async () => {
    const copies: Array<[string, string]> = []
    const { stamp } = fakeStamp()

    const result = await preparePublishedSource(
      input({
        stamp,
        archive: {
          copy: async (fromKey: string, toKey: string) => {
            copies.push([fromKey, toKey])
          },
        },
        writeSource: async () => ({ repos: [{ written: true, sha: 'source-sha' }], failed: [] }),
      }),
    )

    // Copied from the archive the editing runtime just refreshed — not
    // re-exported — and into this environment's prefix only.
    expect(copies).toEqual([[EDITING_ARCHIVE, ARCHIVE]])
    expect(result.archiveKey).toBe(ARCHIVE)
  })

  it('refuses when the environment archive could not be written', async () => {
    const { stamp } = fakeStamp()
    const run = preparePublishedSource(
      input({
        stamp,
        archive: {
          copy: async () => {
            throw new Error('AccessDenied')
          },
        },
        writeSource: async () => ({ repos: [{ written: true, sha: 'source-sha' }], failed: [] }),
      }),
    )

    await expect(run).rejects.toBeInstanceOf(PublishedSourceStaleError)
    await expect(run).rejects.toThrow(/AccessDenied/)
  })

  it('writes nothing outside the publishing environment, whichever environment publishes', async () => {
    for (const environment of ['production', 'staging'] as const) {
      const { stamp, objects } = fakeStamp()
      const copies: Array<[string, string]> = []
      const result = await preparePublishedSource(
        input({
          environment,
          stamp,
          archive: {
            copy: async (fromKey: string, toKey: string) => {
              copies.push([fromKey, toKey])
            },
          },
          writeSource: async () => ({ repos: [{ written: true, sha: 'source-sha' }], failed: [] }),
        }),
      )

      const prefix = `p1/published/${environment}/`
      expect(result.stampKey.startsWith(prefix)).toBe(true)
      expect(result.archiveKey.startsWith(prefix)).toBe(true)
      for (const key of objects.keys()) expect(key.startsWith(prefix)).toBe(true)
      // The only object outside the prefix is the one it READS (the editing
      // runtime's archive); every write is inside.
      for (const [, toKey] of copies) expect(toKey.startsWith(prefix)).toBe(true)
      expect(copies.map(([fromKey]) => fromKey)).toEqual([EDITING_ARCHIVE])
    }
  })

  it('writes the stamp only after the source write, then reads it back', async () => {
    const order: string[] = []
    const objects = new Map<string, string>()
    const stamp = {
      write: async (key: string, sha: string) => {
        order.push('stamp-write')
        objects.set(key, sha)
      },
      read: async (key: string) => {
        order.push('stamp-read')
        return objects.get(key) ?? null
      },
    }

    await preparePublishedSource(
      input({
        stamp,
        writeSource: async () => {
          order.push('source-write')
          return { repos: [{ written: true, sha: 'source-sha' }], failed: [] }
        },
      }),
    )

    expect(order).toEqual(['source-write', 'stamp-write', 'stamp-read'])
  })

  it('refuses when the host could not write the source (a warning is not enough)', async () => {
    const { stamp } = fakeStamp()
    const run = preparePublishedSource(
      input({
        stamp,
        writeSource: async () => ({ repos: [], failed: [{ runtimeKey: 'ws:proj:p1', reason: 'ENOSPC' }] }),
      }),
    )

    await expect(run).rejects.toBeInstanceOf(PublishedSourceStaleError)
    await expect(run).rejects.toThrow(/ENOSPC/)
  })

  it('refuses when the host answered but wrote no repo', async () => {
    const { stamp } = fakeStamp()
    const run = preparePublishedSource(
      input({
        stamp,
        writeSource: async () => ({
          repos: [{ written: false, sha: null, reason: 'the guest exported no published source' }],
          failed: [],
        }),
      }),
    )

    await expect(run).rejects.toBeInstanceOf(PublishedSourceStaleError)
    await expect(run).rejects.toThrow(/exported no published source/)
  })

  it('refuses when the stamp reads back as something else', async () => {
    const { stamp } = fakeStamp({ readBack: 'a-different-sha' })
    const run = preparePublishedSource(
      input({
        stamp,
        writeSource: async () => ({ repos: [{ written: true, sha: 'source-sha' }], failed: [] }),
      }),
    )

    await expect(run).rejects.toBeInstanceOf(PublishedSourceStaleError)
    await expect(run).rejects.toThrow(/reads back as/)
  })

  it('refuses two runtimes that wrote different sources', async () => {
    const { stamp } = fakeStamp()
    const run = preparePublishedSource(
      input({
        stamp,
        writeSource: async () => ({
          repos: [
            { written: true, sha: 'sha-a' },
            { written: true, sha: 'sha-b' },
          ],
          failed: [],
        }),
      }),
    )

    await expect(run).rejects.toThrow(/different sources/)
  })

  it('refuses a server-backed publish that cannot name the commit it ships', async () => {
    const { stamp } = fakeStamp()
    await expect(preparePublishedSource(input({ commitSha: null, stamp }))).rejects.toBeInstanceOf(
      PublishedSourceStaleError,
    )
  })

  it('does nothing for a static app: no runtime boots its source', async () => {
    const { stamp, objects } = fakeStamp()
    let asked = false

    const result = await preparePublishedSource(
      input({
        serverBacked: false,
        stamp,
        writeSource: async () => {
          asked = true
          return { repos: [{ written: true, sha: 'x' }], failed: [] }
        },
      }),
    )

    expect(result.sourceSha).toBeNull()
    expect(asked).toBe(false)
    expect(objects.size).toBe(0)
  })

  it('treats the editing pod as the writer for a knative-edited project (its own flush wrote it)', async () => {
    // A Knative pod persists the repo AND the archive with its own credentials
    // inside `/agent/git-flush`, which the caller already awaited.
    const { stamp, objects } = fakeStamp()
    const result = await preparePublishedSource(input({ editingSubstrate: 'knative', stamp }))

    expect(result.sourceSha).toBe('editing-head')
    expect(objects.get(STAMP)).toBe('editing-head')
  })
})
