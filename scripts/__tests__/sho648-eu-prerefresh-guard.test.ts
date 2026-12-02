// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-648 §C(1) — `check-eu-prerefresh-rows.sh`, the guard that runs before
 * EU's `REFRESH PUBLICATION`.
 *
 * The failure it exists for: EU wrote 20 `lifecycle_email_sends` rows before the
 * refresh, so the tablesync COPY of that table collided on the primary key,
 * Postgres disabled `sub_from_us`, and the v2.7.0 deploy died with the mesh
 * broken. The guard must name the blocking table and leave the subscription
 * enabled by never issuing the refresh.
 *
 * `kubectl` is replaced by a recorder that answers the three queries the script
 * makes; every fixture below is a different database state.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dir, '..', '..')
const SCRIPT = join(REPO_ROOT, '.github', 'scripts', 'check-eu-prerefresh-rows.sh')

const WORK = mkdtempSync(join(tmpdir(), 'sho648-guard-'))
afterAll(() => rmSync(WORK, { recursive: true, force: true }))

interface Fixture {
  /** Does `sub_from_us` exist on this cluster? */
  subscriptionExists?: boolean
  /** Relations the refresh would newly add (`public.x`). */
  pending?: string[]
  /** Local row counts, keyed by relation name. */
  rows?: Record<string, number>
}

/**
 * Runs the guard with a stub `kubectl` that answers exactly the queries the
 * script issues, and records whether any REFRESH was ever emitted.
 */
function runGuard(fixture: Fixture) {
  const dir = mkdtempSync(join(WORK, 'run-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const calls = join(dir, 'calls.log')
  writeFileSync(calls, '')

  const pending = (fixture.pending ?? []).join('\n')
  const rowCases = Object.keys(fixture.rows ?? {}).length
    ? Object.entries(fixture.rows ?? {})
        .map(([rel, n]) => `  *to_regclass*${rel}*) echo ${n}; exit 0 ;;`)
        .join('\n')
    : ''
  const subsBranches = `${rowCases}
  *to_regclass*) echo 0; exit 0 ;;`

  writeFileSync(
    join(bin, 'kubectl'),
    `#!/bin/sh
printf '%s\\n' "$*" >> "${calls}"
case "$*" in
${subsBranches}
  *pg_publication_tables*)
    cat <<'EOF'
${pending}
EOF
    exit 0 ;;
  *"FROM pg_subscription WHERE subname"*)
    echo ${fixture.subscriptionExists === false ? 0 : 1}; exit 0 ;;
esac
echo "unexpected kubectl call: $*" >&2
exit 3
`,
  )
  chmodSync(join(bin, 'kubectl'), 0o755)

  const proc = Bun.spawnSync(['bash', SCRIPT, 'shogo-production-system'], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      KUBECTL: join(bin, 'kubectl'),
      PG_PRIMARY: 'platform-pg-1',
    },
    stdout: 'pipe',
    stderr: 'pipe',
  })

  return {
    status: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    calls: readFileSync(calls, 'utf8'),
  }
}

describe('check-eu-prerefresh-rows.sh', () => {
  test('is executable', () => {
    expect(readFileSync(SCRIPT, 'utf8').split('\n')[0]).toBe('#!/usr/bin/env bash')
  })

  test('passes when there is no subscription yet (first deploy)', () => {
    const out = runGuard({ subscriptionExists: false })
    expect(out.status).toBe(0)
    expect(out.stdout).toContain('nothing to refresh')
    expect(out.calls).not.toContain('pg_publication_tables')
  })

  test('passes when the refresh adds no relation', () => {
    const out = runGuard({ pending: [] })
    expect(out.status).toBe(0)
    expect(out.stdout).toContain('will not copy any table')
  })

  test('passes when every newly published table is still empty here', () => {
    const out = runGuard({
      pending: ['public.lifecycle_email_sends', 'public.usage_events'],
      rows: { 'public.lifecycle_email_sends': 0, 'public.usage_events': 0 },
    })
    expect(out.status).toBe(0)
    expect(out.stdout).toContain('no duplicate-key risk')
  })

  test('fails, names the table and its row count, when it already has local rows', () => {
    const out = runGuard({
      pending: ['public.lifecycle_email_sends'],
      rows: { 'public.lifecycle_email_sends': 20 },
    })
    expect(out.status).toBe(1)
    expect(out.stderr).toContain('public.lifecycle_email_sends (20 local row(s))')
    // The point of failing here rather than after the COPY: nothing was refreshed.
    expect(out.calls.toLowerCase()).not.toContain('refresh publication')
    expect(out.stderr).toContain('sub_from_us is still ENABLED')
  })

  test('names only the blocking table when several are pending', () => {
    const out = runGuard({
      pending: ['public.a_empty', 'public.b_has_rows', 'public.c_empty'],
      rows: { 'public.a_empty': 0, 'public.b_has_rows': 537, 'public.c_empty': 0 },
    })
    expect(out.status).toBe(1)
    expect(out.stderr).toContain('public.b_has_rows (537 local row(s))')
    expect(out.stderr).not.toContain('public.a_empty (')
    expect(out.stderr).not.toContain('public.c_empty (')
  })
})
