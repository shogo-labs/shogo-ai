// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// SHO-736 §C — a published pod that hydrated the wrong source must not report
// ready.
//
// A publish stamps the sha of the source it wrote on the pod
// (`SHOGO_PUBLISHED_COMMIT_SHA`). Before this, nothing compared that with what
// the pod actually restored, so three revisions in a row served the same
// hours-old archive while every deployment row named the new commit. Now a
// mismatch keeps `/ready` at 503: the revision never becomes Ready, the publish's
// readiness wait fails, and the previous revision keeps serving.

import { describe, expect, it } from 'bun:test'
import { publishedSourceVerdict } from './preview-manager'
import { computePublishedReadiness } from './published-readiness'

const EXPECTED = 'a'.repeat(40)

describe('publishedSourceVerdict', () => {
  it('serves the source the publish shipped', () => {
    expect(publishedSourceVerdict({ expected: EXPECTED, actual: EXPECTED, source: 'git' })).toEqual({
      ok: true,
      reason: null,
    })
  })

  it('refuses a repo restored at a different commit', () => {
    const verdict = publishedSourceVerdict({ expected: EXPECTED, actual: 'b'.repeat(40), source: 'git' })
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toContain('PUBLISHED_SOURCE_STALE')
    expect(verdict.reason).toContain(EXPECTED.slice(0, 12))
    expect(verdict.reason).toContain('b'.repeat(12))
  })

  it('refuses an archive whose stamp names a different commit', () => {
    const verdict = publishedSourceVerdict({ expected: EXPECTED, actual: 'c'.repeat(40), source: 's3' })
    expect(verdict.ok).toBe(false)
    expect(verdict.reason).toContain('PUBLISHED_SOURCE_STALE')
    expect(verdict.reason).toContain('S3 archive')
  })

  it('refuses when it cannot prove anything at all', () => {
    for (const actual of [null, '', '   ']) {
      const verdict = publishedSourceVerdict({ expected: EXPECTED, actual, source: 's3' })
      expect(verdict.ok).toBe(false)
      expect(verdict.reason).toContain('PUBLISHED_SOURCE_UNVERIFIED')
    }
  })

  it('warns and serves when the pod was rolled by an API that sets no stamp', () => {
    const verdict = publishedSourceVerdict({ expected: null, actual: 'd'.repeat(40), source: 'git' })
    expect(verdict.ok).toBe(true)
    expect(verdict.reason).toContain('no SHOGO_PUBLISHED_COMMIT_SHA')
  })
})

describe('computePublishedReadiness', () => {
  const healthy = { apiReady: true, apiServerPhase: 'healthy' }

  it('is ready when the source is the published commit', () => {
    const decision = computePublishedReadiness({
      ...healthy,
      source: { expected: EXPECTED, actual: EXPECTED, ok: true, reason: null },
    })
    expect(decision.status).toBe(200)
    expect(decision.body.ready).toBe(true)
  })

  it('is NOT ready when the source is not the published commit, even though the app is up', () => {
    const decision = computePublishedReadiness({
      ...healthy,
      source: { expected: EXPECTED, actual: 'b'.repeat(40), ok: false, reason: 'PUBLISHED_SOURCE_STALE' },
    })
    expect(decision.status).toBe(503)
    expect(decision.body).toMatchObject({ ready: false })
    if (!decision.body.ready) {
      expect(decision.body.reason).toContain('PUBLISHED_SOURCE_STALE')
    }
  })

  it('still gates on the inner API server when no source verdict was made', () => {
    expect(computePublishedReadiness({ apiReady: false, apiServerPhase: 'idle', source: null }).status).toBe(503)
    expect(computePublishedReadiness({ apiReady: true, apiServerPhase: 'healthy', source: null }).status).toBe(200)
  })
})
