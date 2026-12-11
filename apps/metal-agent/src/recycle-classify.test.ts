// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * recycle-classify — one real-shaped failed step per class.
 *
 * The details are the ones production actually logged (see SHO-711): the abort
 * log had 8,768 lines a day and none of them said which fail-closed cause it was,
 * so these strings are copied from what the guest and the store really emit, not
 * invented to fit the regexes.
 */

import { describe, expect, test } from 'bun:test'
import { classifyRecycleFailure, type RecycleAbortClass } from './recycle-classify'

const CASES: Array<[string, string, RecycleAbortClass]> = [
  ['idle', '2 agent turn(s) in flight', 'idle'],
  ['lock', 'an open or suspend is in flight; retry shortly', 'lock'],
  ['resume', 'fc-api resume: 503 no free tap', 'resume'],
  ['members', 'workspace member list unknown; member backups would be skipped', 'members'],
  ['foreign_members', 'ws:ws:abc/m1: drain failed (HTTP 500)', 'members'],
  ['checkpoint', 'no repo: nothing to commit', 'checkpoint_no_repo'],
  ['checkpoint', 'checkpoint commit failed (500): fatal: not a git repository (or any parent): .git', 'checkpoint_no_repo'],
  ['checkpoint', 'checkpoint commit failed (504)', 'checkpoint_failed'],
  ['repo', 'git history is untrusted (create-only VM found an existing durable repo); durable repo left as is', 'repo_untrusted'],
  ['repo', 'repo quarantined (etag=none)', 'repo_lineage_none'],
  ['repo', 'repo lost (etag="9f2c1a")', 'repo_conflict'],
  ['repo', 'fatal: bad object 3f9a1c0 in .git/objects', 'repo_corrupt'],
  ['repo', 'export exceeds 5368709120 bytes (read 5368709121)', 'repo_too_large'],
  ['data', 'database not persisted (snapshot failed) — Could not snapshot the project database: database disk image is malformed', 'data_snapshot_failed'],
  ['data', 'database not persisted (untrusted) — its lineage (etag="d1") no longer matches the durable archive', 'data_untrusted'],
  ['home', 'home directory is over the guest\'s export limit (home_packed_too_large (67109888 bytes) over the 67108864-byte limit)', 'home_too_large'],
  ['home', 'home directory is over the guest\'s export limit (home_too_many_entries (20001) over the 20000-byte limit)', 'home_too_large'],
  ['home', 'home directory not persisted — home-state hydrate failed at assign (etag mismatch)', 'home_untrusted'],
  ['source', 'ENOSPC: no space left on device, mkdtemp \'/data/.shogo-spool/shogo-home-export-3Zhibx\'', 'enospc'],
  ['home', 'ENOSPC: no space left on device, write', 'enospc'],
  ['stop-tasks', 'guest refused: HTTP 502', 'stop_tasks'],
  ['source', 'source upload refused (lineage)', 'source'],
  ['published-data', 'exportPublishedData threw', 'other'],
  ['whatever', 'no step failed', 'other'],
]

describe('classifyRecycleFailure', () => {
  for (const [step, detail, want] of CASES) {
    test(`${step}: ${detail.slice(0, 60)} → ${want}`, () => {
      expect(classifyRecycleFailure({ step, detail })).toBe(want)
    })
  }

  test('ENOSPC wins over the step, because it is one problem with one fix', () => {
    // A full host fails whichever step touched the disk; keying the rotation
    // streak on `data` vs `home` for the same full disk would restart the count.
    for (const step of ['data', 'home', 'repo', 'source', 'checkpoint']) {
      expect(classifyRecycleFailure({ step, detail: 'ENOSPC: no space left on device' })).toBe('enospc')
    }
  })

  test('a missing detail still classifies by step', () => {
    expect(classifyRecycleFailure({ step: 'data' })).toBe('data_snapshot_failed')
    expect(classifyRecycleFailure({ step: 'home' })).toBe('home_untrusted')
    expect(classifyRecycleFailure({ step: 'repo' })).toBe('repo_conflict')
  })
})
