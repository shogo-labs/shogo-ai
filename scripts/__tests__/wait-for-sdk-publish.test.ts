// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * `.github/scripts/wait-for-sdk-publish.sh` (SHO-647).
 *
 * On the v2.7.0 tag, deploy.yml's "Rebuild runtime images pinned to the release
 * SDK" started while "Publish SDK" was still running, so the image build's
 * `bun install` hit a 404 on `sdk-2.7.0.tgz` and every prod job after it was
 * skipped.
 *
 * The gate has to hold the deploy until that publish run finishes, and it has
 * to be red - with the run URL and the fix - when it does not. So these cases
 * run the real script against a fake `gh` on PATH, the way the other
 * `.github/scripts/test/*` suites drive their helpers.
 *
 *   bun test scripts/__tests__/wait-for-sdk-publish.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCRIPT = join(REPO_ROOT, '.github', 'scripts', 'wait-for-sdk-publish.sh')

const RUN_URL = 'https://github.com/shogo-labs/shogo-ai/actions/runs/46460534983'

/** `gh api <runs url>` output with the given runs in it. */
function runsJson(runs: { id?: number; branch?: string; status: string; conclusion?: string | null }[]): string {
  return JSON.stringify({
    total_count: runs.length,
    workflow_runs: runs.map((r, i) => ({
      id: r.id ?? 46460534983 + i,
      head_branch: r.branch ?? 'v2.7.0',
      status: r.status,
      conclusion: r.conclusion ?? null,
      html_url: RUN_URL,
      run_attempt: 1,
      created_at: `2026-11-30T16:19:0${i}Z`,
    })),
  })
}

interface Harness {
  dir: string
  /** Successive `gh api` answers; the last one repeats. */
  respond: (answers: string[]) => void
  calls: () => string
  summary: () => string
}

/**
 * A fake `gh` that returns `1.json`, `2.json`, … to successive calls (the last
 * answer repeats) and records every invocation.
 */
function harness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'wait-sdk-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const gh = join(bin, 'gh')
  writeFileSync(
    gh,
    [
      '#!/usr/bin/env bash',
      'set -uo pipefail',
      'echo "$*" >> "$FAKE_GH_CALLS"',
      'n=$(( $(cat "$FAKE_GH_COUNT" 2>/dev/null || echo 0) + 1 ))',
      'echo "$n" > "$FAKE_GH_COUNT"',
      'f="$FAKE_GH_DIR/$n.json"',
      'if [ ! -f "$f" ]; then f="$(ls "$FAKE_GH_DIR"/*.json | sort -V | tail -1)"; fi',
      'cat "$f"',
      '',
    ].join('\n'),
  )
  chmodSync(gh, 0o755)

  return {
    dir,
    respond(answers: string[]) {
      for (const [i, body] of answers.entries()) writeFileSync(join(dir, `${i + 1}.json`), body)
    },
    calls: () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8') : ''),
    summary: () => (existsSync(join(dir, 'summary.md')) ? readFileSync(join(dir, 'summary.md'), 'utf8') : ''),
  }
}

function run(h: Harness, tag = 'v2.7.0', extraEnv: Record<string, string> = {}) {
  writeFileSync(join(h.dir, 'summary.md'), '')
  const res = spawnSync('bash', [SCRIPT, tag, 'abc123def456'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${join(h.dir, 'bin')}:${process.env.PATH}`,
      FAKE_GH_DIR: h.dir,
      FAKE_GH_COUNT: join(h.dir, 'count'),
      FAKE_GH_CALLS: join(h.dir, 'calls'),
      GITHUB_REPOSITORY: 'shogo-labs/shogo-ai',
      GITHUB_STEP_SUMMARY: join(h.dir, 'summary.md'),
      // Tests must not wait like a release does.
      PUBLISH_WAIT_POLL_SECONDS: '0',
      PUBLISH_WAIT_FIND_SECONDS: '2',
      ...extraEnv,
    },
  })
  return { code: res.status ?? -1, out: `${res.stdout}${res.stderr}` }
}

describe('wait-for-sdk-publish.sh', () => {
  test('in_progress -> completed/success exits 0', () => {
    const h = harness()
    h.respond([runsJson([{ status: 'in_progress' }]), runsJson([{ status: 'completed', conclusion: 'success' }])])

    const { code, out } = run(h)
    expect(code).toBe(0)
    expect(out).toContain('finished successfully')
    expect(h.summary()).toContain('SDK publish gate')
    // It asked for the publish workflow's push runs for this exact commit.
    expect(h.calls()).toContain('actions/workflows/publish-sdk.yml/runs')
    expect(h.calls()).toContain('head_sha=abc123def456')
    expect(h.calls()).toContain('event=push')
  })

  test('completed/failure exits 1, naming the run and the fix', () => {
    const h = harness()
    h.respond([runsJson([{ status: 'completed', conclusion: 'failure' }])])

    const { code, out } = run(h)
    expect(code).toBe(1)
    expect(out).toContain('::error::')
    expect(out).toContain(RUN_URL)
    expect(out).toContain("Re-run publish-sdk.yml's failed job")
    expect(out).toContain('re-run this deploy')
  })

  test('a cancelled publish is red too — a cancelled run published nothing', () => {
    const h = harness()
    h.respond([runsJson([{ status: 'completed', conclusion: 'cancelled' }])])
    const { code, out } = run(h)
    expect(code).toBe(1)
    expect(out).toContain('cancelled')
  })

  test('no run for the tag exits 1 once the not-found window is spent', () => {
    const h = harness()
    h.respond([runsJson([])])

    const { code, out } = run(h)
    expect(code).toBe(1)
    expect(out).toContain('No publish-sdk.yml push run for tag v2.7.0')
    expect(out).toContain('re-run this deploy')
  })

  test('a run for a different tag at the same commit does not satisfy the gate', () => {
    // publish-sdk also triggers on `sdk-v*` hotfix tags; only the release tag's
    // own run means this release's packages are on npm.
    const h = harness()
    h.respond([
      runsJson([
        { id: 1, branch: 'sdk-v2.7.0', status: 'completed', conclusion: 'success' },
        { id: 2, branch: 'v2.7.0', status: 'in_progress' },
      ]),
      runsJson([
        { id: 1, branch: 'sdk-v2.7.0', status: 'completed', conclusion: 'success' },
        { id: 2, branch: 'v2.7.0', status: 'completed', conclusion: 'success' },
      ]),
    ])

    const { code, out } = run(h)
    expect(code).toBe(0)
    // It polled: the first answer (the other tag's green run) did not count.
    expect(h.calls().trim().split('\n')).toHaveLength(2)
    expect(out).toContain('run 2 (attempt 1)')
  })

  test('a non-release tag has no publish to wait for', () => {
    const h = harness()
    h.respond([runsJson([])])
    const { code, out } = run(h, 'v2.7')
    expect(code).toBe(0)
    expect(out).toContain('is not a release tag')
    expect(h.calls()).toBe('')
  })
})
