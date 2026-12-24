// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.

/**
 * Why a recycle or rotation attempt aborted, as a small closed set.
 *
 * Before this, the only signal was the free-text `detail` of whichever backup
 * step failed, and it was never emitted: a 24 h window showed 8,768
 * `[pool] recycle … ABORTED` lines against 155 `recycled`, and nothing in them
 * said which of the five fail-closed causes it was — so the abort/success ratio
 * could be seen but not explained, and `rotateStale` could not key its
 * escalation streak on anything stable (a detail carrying a byte count or a
 * quarantine key never repeated, so the streak never reached 6).
 *
 * The class is a pure function of the step and its detail: no clock, no VM
 * state, so the same log line always classifies the same way.
 */
export type RecycleAbortClass =
  | 'idle'
  | 'lock'
  | 'resume'
  | 'members'
  | 'checkpoint_no_repo'
  | 'checkpoint_failed'
  | 'repo_untrusted'
  | 'repo_lineage_none'
  | 'repo_conflict'
  | 'repo_corrupt'
  | 'repo_too_large'
  | 'data_snapshot_failed'
  | 'data_untrusted'
  | 'home_too_large'
  | 'home_untrusted'
  | 'enospc'
  | 'stop_tasks'
  | 'source'
  | 'other'

/** The `detail`s that mean the host or guest ran out of disk, whichever step saw it. */
const ENOSPC = [/ENOSPC/i, /no space left on device/i, /disk quota exceeded/i]
const REPO_CORRUPT = [/bad object/i, /missing blob/i, /repo-corrupt/i, /repository is corrupt/i, /not a git repository/i]
const REPO_TOO_LARGE = [/exceeds \d+ bytes/i, /repo archive .* too large/i, /too large/i]
/** The `home-state` 413 body now names its ceiling (SHO-711 §2). */
const HOME_TOO_LARGE = [/home_too_many_entries/, /home_raw_too_large/, /home_packed_too_large/, /over the .*export limit/i]

function matches(patterns: RegExp[], detail: string): boolean {
  return patterns.some((p) => p.test(detail))
}

/**
 * Classify a failed recycle step. `home_too_large`, `repo_lineage_none`,
 * `repo_conflict` and `data_snapshot_failed` are the four classes the rotation
 * dead loop was stuck on; `idle`/`lock` are not dead ends at all (the backup
 * never ran) and `rotateStale` must not count them toward a streak.
 */
export function classifyRecycleFailure(step: { step: string; detail?: string }): RecycleAbortClass {
  const detail = step.detail ?? ''
  // ENOSPC reaches whichever step touched the disk, so it is classified by the
  // detail before the step: "the host is full" is the same problem and the same
  // fix whether it killed the home pack or the source archive (SHO-551/SHO-710).
  if (matches(ENOSPC, detail)) return 'enospc'

  switch (step.step) {
    case 'idle':
      return 'idle'
    case 'lock':
      return 'lock'
    case 'resume':
      return 'resume'
    case 'members':
    case 'foreign_members':
      return 'members'
    case 'checkpoint':
      // The guest answers `skipped: no-repo` for a root with no `.git` now; an
      // older guest still fails the commit with git's own wording.
      return /no repo|no-repo|nothing to commit|not a git repository/i.test(detail) ? 'checkpoint_no_repo' : 'checkpoint_failed'
    case 'repo':
      if (/git history is untrusted|quarantined the repo of UNTRUSTED|lineage is untrusted/i.test(detail)) return 'repo_untrusted'
      if (/etag=none/.test(detail)) return 'repo_lineage_none'
      if (matches(REPO_TOO_LARGE, detail)) return 'repo_too_large'
      if (matches(REPO_CORRUPT, detail)) return 'repo_corrupt'
      return 'repo_conflict'
    case 'data':
      // `recycle` labels the two cases in the step detail: a database nobody can
      // snapshot needs a human, a database whose lineage is unproven needs the
      // SHO-442-style reconcile. Different fixes, different classes.
      if (/untrusted/i.test(detail)) return 'data_untrusted'
      return 'data_snapshot_failed'
    case 'home':
      if (matches(HOME_TOO_LARGE, detail)) return 'home_too_large'
      return 'home_untrusted'
    case 'stop-tasks':
      return 'stop_tasks'
    case 'source':
      return 'source'
    default:
      return 'other'
  }
}
