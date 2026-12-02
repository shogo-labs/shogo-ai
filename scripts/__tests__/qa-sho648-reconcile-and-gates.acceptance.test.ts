// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-648 acceptance — the parts the deploy wiring tests do not reach.
 *
 * AC7: `.github/scripts/reconcile-new-replicated-tables.sh` must copy the EU rows
 * of a relation the US `copy_data = false` refresh added, skip the ones US
 * already has, and FAIL when a primary key is still missing afterwards.
 * AC7: the US refresh step must not be `continue-on-error` any more.
 * AC2: `Run Prisma migrations` must be keyed on the RESOLVED image
 * (`steps.release.outputs.api_changed`), because in promote mode only
 * `Resolve release images` sets that flag and `needs.detect-changes` stays false.
 *
 * `kubectl` is replaced by a stub that answers the queries the script issues and
 * records every SQL string it is handed, so the assertions are about the SQL the
 * script would really send to Postgres.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const REPO_ROOT = resolve(import.meta.dir, '..', '..')
const SCRIPT = join(REPO_ROOT, '.github', 'scripts', 'reconcile-new-replicated-tables.sh')
const DEPLOY = join(REPO_ROOT, '.github', 'workflows', 'deploy.yml')

const WORK = mkdtempSync(join(tmpdir(), 'sho648-reconcile-'))
afterAll(() => rmSync(WORK, { recursive: true, force: true }))

let binDir = ''

beforeAll(() => {
  binDir = join(WORK, 'bin')
  mkdirSync(binDir, { recursive: true })
  // The stub distinguishes the two clusters the way the script does: US is the
  // invocation that carries `--kubeconfig`, EU is the one that does not.
  writeFileSync(
    join(binDir, 'kubectl'),
    `#!/bin/bash
region=eu
if [ "$1" = "--kubeconfig" ]; then region=us; shift 2; fi
printf '%s\\t%s\\n' "$region" "$*" >> "$CALLS"
case "$*" in
  *"get pods"*)
    echo "\${US_POD:-platform-pg-us-1}"
    exit 0 ;;
  *" -f -"*)
    cat >> "$SQL_LOG"
    exit "\${INSERT_STATUS:-0}" ;;
  *indisprimary*)
    cat "$PK_FILE"
    exit 0 ;;
  *"CREATE SCHEMA IF NOT EXISTS"*)
    exit 0 ;;
  *"COPY (SELECT * FROM"*)
    cat "$EU_ROWS"
    exit 0 ;;
  *"COPY shogo_reconcile.stage FROM STDIN"*)
    cat >> "$COPY_LOG"
    exit 0 ;;
  *"SELECT count(*) FROM shogo_reconcile.stage;"*)
    echo "\${STAGED:-0}"
    exit 0 ;;
  *"WHERE NOT EXISTS"*)
    echo "\${MISSING:-0}"
    exit 0 ;;
  *"DROP TABLE IF EXISTS"*)
    exit 0 ;;
esac
echo "unexpected kubectl call: $*" >&2
exit 3
`,
  )
  chmodSync(join(binDir, 'kubectl'), 0o755)
})

interface Fixture {
  relations: string
  primaryKey?: string
  euRows?: string
  staged?: number
  missing?: number
  insertStatus?: number
  /** Resolve the US primary pod through `kubectl get pods` instead of the env. */
  lookupUsPod?: boolean
}

function runReconcile(fixture: Fixture) {
  const dir = mkdtempSync(join(WORK, 'run-'))
  const relationFile = join(dir, 'added-replicated-tables.txt')
  writeFileSync(relationFile, fixture.relations)

  const pkFile = join(dir, 'pk.txt')
  writeFileSync(pkFile, fixture.primaryKey ?? 'id')
  const euRows = join(dir, 'eu-rows.tsv')
  writeFileSync(euRows, fixture.euRows ?? '')

  const files = {
    CALLS: join(dir, 'calls.log'),
    SQL_LOG: join(dir, 'sql.log'),
    COPY_LOG: join(dir, 'copy.log'),
  }
  for (const f of Object.values(files)) writeFileSync(f, '')

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    PATH: `${binDir}:${process.env.PATH}`,
    KUBECTL: join(binDir, 'kubectl'),
    PSQL_BIN: 'psql',
    US_NS_SYSTEM: 'shogo-production-system',
    EU_NS_SYSTEM: 'shogo-production-system',
    US_KUBECONFIG: join(dir, 'us.kubeconfig'),
    EU_PG_PRIMARY: 'platform-pg-eu-1',
    PK_FILE: pkFile,
    EU_ROWS: euRows,
    STAGED: String(fixture.staged ?? 0),
    MISSING: String(fixture.missing ?? 0),
    INSERT_STATUS: String(fixture.insertStatus ?? 0),
    ...files,
  }
  if (fixture.lookupUsPod !== false) delete env.US_PG_PRIMARY
  else env.US_PG_PRIMARY = 'platform-pg-us-1'

  const proc = Bun.spawnSync(['bash', SCRIPT, relationFile], {
    env,
    stdout: 'pipe',
    stderr: 'pipe',
  })

  return {
    status: proc.exitCode,
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    calls: readFileSync(files.CALLS, 'utf8'),
    sql: readFileSync(files.SQL_LOG, 'utf8'),
    copied: readFileSync(files.COPY_LOG, 'utf8'),
  }
}

describe('reconcile-new-replicated-tables.sh (SHO-648 §C)', () => {
  test('is executable bash', () => {
    expect(readFileSync(SCRIPT, 'utf8').split('\n')[0]).toBe('#!/usr/bin/env bash')
  })

  test('streams EU’s rows into US and merges them on the primary key, tagged with the sub_from_eu origin', () => {
    const out = runReconcile({
      relations: 'public.shogo_credit_grants\n',
      euRows: '1\t501\n2\t502\n3\t503\n',
      staged: 3,
      missing: 0,
      lookupUsPod: true,
    })

    expect(out.stderr).toBe('')
    expect(out.status).toBe(0)
    // EU's COPY went to stdout and US consumed exactly those rows.
    expect(out.copied).toBe('1\t501\n2\t502\n3\t503\n')
    // The insert is idempotent (skip what US already has) and is marked as
    // having come from EU, so `origin = none` does not echo it back.
    expect(out.sql).toContain("pg_replication_origin_session_setup('pg_' || oid)")
    expect(out.sql).toContain(
      'INSERT INTO public.shogo_credit_grants SELECT * FROM shogo_reconcile.stage ON CONFLICT (id) DO NOTHING;',
    )
    // The origin is set in the same session as the insert, and before it.
    const originAt = out.sql.indexOf('pg_replication_origin_session_setup')
    const insertAt = out.sql.indexOf('INSERT INTO')
    expect(originAt).toBeGreaterThan(-1)
    expect(insertAt).toBeGreaterThan(originAt)
    expect(out.stdout).toContain('✓ 3 EU row(s) staged, 0 primary keys missing on US')
    // Staging lives outside `public`, so it can never replicate.
    expect(out.sql).toContain('shogo_reconcile')
  })

  test('resolves the US primary from the cluster when no pod is given', () => {
    const out = runReconcile({ relations: 'public.t\n', staged: 1, missing: 0 })
    expect(out.calls).toContain('cnpg.io/instanceRole=primary')
  })

  test('skips rows US already has instead of failing (ON CONFLICT DO NOTHING)', () => {
    const out = runReconcile({
      relations: 'public.t\n',
      euRows: '1\ta\n2\tb\n',
      staged: 2,
      // US already had both: the reconcile is a no-op, not an error.
      missing: 0,
    })
    expect(out.status).toBe(0)
    expect(out.sql).toContain('ON CONFLICT (id) DO NOTHING')
    expect(out.stdout).toContain('0 primary keys missing on US')
  })

  test('fails, naming the relation and the count, when a primary key is still missing', () => {
    const out = runReconcile({
      relations: 'public.shogo_credit_grants\n',
      euRows: '1\ta\n2\tb\n3\tc\n',
      staged: 3,
      missing: 2,
    })
    expect(out.status).toBe(1)
    expect(out.stderr).toContain(
      'public.shogo_credit_grants: 2 of 3 EU primary key(s) are still missing on US after the reconcile',
    )
  })

  test('refuses a relation without a primary key rather than guessing', () => {
    const out = runReconcile({ relations: 'public.t\n', primaryKey: '', staged: 0 })
    expect(out.status).toBe(1)
    expect(out.stderr).toContain('public.t has no primary key; cannot reconcile without one')
    expect(out.sql).not.toContain('INSERT INTO')
  })

  test('fails the deploy when the stream itself fails', () => {
    const out = runReconcile({
      relations: 'public.t\n',
      staged: 1,
      missing: 0,
      insertStatus: 1,
    })
    expect(out.status).toBe(1)
  })

  test('does nothing when the refresh added no relation', () => {
    const out = runReconcile({ relations: '\n\n# nothing added\n' })
    expect(out.status).toBe(0)
    expect(out.stdout).toContain('nothing to reconcile')
    expect(out.calls).not.toContain('::group::')
    expect(out.sql).toBe('')
  })

  test('handles a composite primary key', () => {
    const out = runReconcile({
      relations: 'public.chat_reminders\n',
      primaryKey: 'workspace_id, id',
      staged: 1,
      missing: 0,
    })
    expect(out.status).toBe(0)
    expect(out.sql).toContain('ON CONFLICT (workspace_id, id) DO NOTHING')
    // The verification compares the whole tuple, not just its first column.
    expect(out.calls).toContain('(t.workspace_id, t.id) = (s.workspace_id, s.id)')
  })
})

describe('SHO-648 deploy wiring the render-overlay test does not assert', () => {
  const wf = readFileSync(DEPLOY, 'utf8')
  const eu = wf.slice(wf.indexOf('\n  deploy-eu:'))

  /** The `steps:` block of one `- name:` step in the EU job. */
  function stepBody(name: string): string {
    const start = eu.indexOf(`- name: ${name}`)
    expect(start).toBeGreaterThan(-1)
    const next = eu.indexOf('\n      - name:', start + 1)
    const nextJob = eu.indexOf('\n  [a-z-]+:', start + 1)
    const end = Math.min(...[next, nextJob, eu.length].filter((n) => n > 0))
    return eu.slice(start, end === start ? undefined : end)
  }

  test('the US refresh is fatal now, not continue-on-error', () => {
    const body = stepBody('Refresh US subscription for tables published on EU')
    expect(body).not.toContain('continue-on-error')
  })

  test('the reconcile step runs after the US refresh and before the api rollout', () => {
    const usRefresh = eu.indexOf('- name: Refresh US subscription for tables published on EU')
    const reconcile = eu.indexOf('- name: Reconcile rows written on EU before the US refresh')
    const release = eu.indexOf('- name: Apply release images')
    expect(reconcile).toBeGreaterThan(usRefresh)
    expect(release).toBeGreaterThan(reconcile)
  })

  test('Run Prisma migrations is keyed on the resolved image, not detect-changes (promote mode)', () => {
    // Comments mention the old key on purpose; only the `if:` condition counts.
    const conditions = stepBody('Run Prisma migrations')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.startsWith('if:'))
    expect(conditions).toEqual(["if: steps.release.outputs.api_changed == 'true'"])
  })

  test('the EU extension install is keyed on the same resolved flag as the migration Job', () => {
    const body = stepBody('Ensure Postgres extensions')
    expect(body).toContain("if: steps.release.outputs.api_changed == 'true'")
  })
})
