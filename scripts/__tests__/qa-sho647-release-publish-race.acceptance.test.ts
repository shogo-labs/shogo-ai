// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * SHO-647 acceptance: a release deploy cannot build against a half-published SDK.
 *
 * On the v2.7.0 tag, deploy.yml's "Rebuild runtime images pinned to the release
 * SDK" (run 46460535809) started while publish-sdk.yml (run 46460534983,
 * 16:19–16:29Z) was still uploading. `@shogo-ai/sdk/2.7.0`'s version document
 * already answered 200, so the readiness probe said go — but
 * `sdk-2.7.0.tgz` 404'd until ~16:30Z and `@shogo-ai/{cli,agent,voice}@2.7.0`
 * did not exist yet. `bun install` in docker/workspace-deps/Dockerfile failed
 * and every prod job after it was skipped. Re-running the failed jobs fixed it.
 *
 * The reproduction below is the timeline, not a boolean: one stub registry where
 * the version documents go 200 first, the tarballs and the `@shogo-ai/*`
 * dependencies arrive later, and the real CLI (`materialize-runtime-template.ts`)
 * is what has to wait. Both halves of the fix are pinned here — the probe that
 * demands an installable version, and the workflow gate that keeps the deploy
 * from starting at all until the tag's Publish SDK run has finished.
 *
 *   bun test scripts/__tests__/qa-sho647-release-publish-race.acceptance.test.ts
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const CLI = join(REPO_ROOT, 'scripts', 'materialize-runtime-template.ts')
const BUN = process.execPath
const GATE = join(REPO_ROOT, '.github', 'scripts', 'wait-for-sdk-publish.sh')

const servers: { stop: (force?: boolean) => void }[] = []
const dirs: string[] = []
afterEach(() => {
  while (servers.length) servers.pop()?.stop(true)
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tmpDir(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'qa647-'))
  dirs.push(dir)
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(dir, rel)
    mkdirSync(dirname(abs), { recursive: true })
    writeFileSync(abs, content)
  }
  return dir
}

// Async spawn, deliberately: the stub registry lives in this process, and a
// spawnSync would block the event loop the child is waiting on.
async function spawnAndRead(cmd: string, args: string[], env: Record<string, string>, cwd: string) {
  const proc = Bun.spawn([cmd, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  return { code, out: `${out}${err}` }
}

// ---------------------------------------------------------------------------
// A stub npm registry driven by the clock, because the v2.7.0 failure was a
// race: the document, the tarball and the dependent packages became installable
// seconds apart while the deploy was already building.
// ---------------------------------------------------------------------------

interface PackageSpec {
  version: string
  /** Exact `@shogo-ai/*` deps the version document declares. */
  deps?: Record<string, string>
  /** ms after the stub starts before this version document answers 200. */
  docAtMs?: number
  /** ms after the stub starts before its tarball downloads. */
  tarballAtMs?: number
}

function startRegistry(packages: Record<string, PackageSpec>): { port: number; hits: string[] } {
  const startedAt = Date.now()
  const hits: string[] = []
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const url = new URL(req.url)
      const path = decodeURIComponent(url.pathname)
      const elapsed = Date.now() - startedAt
      hits.push(path)
      // /@shogo-ai/<pkg>/-/<pkg>-<version>.tgz -> the tarball a document names
      const tarball = path.match(/^\/@shogo-ai\/([^/]+)\/-\/([^/]+)-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.tgz$/)
      if (tarball) {
        const spec = packages[`@shogo-ai/${tarball[1]}`]
        if (!spec || spec.version !== tarball[3]) return new Response('not found', { status: 404 })
        if (elapsed < (spec.tarballAtMs ?? 0)) return new Response('not found', { status: 404 })
        return new Response('stub-tarball', { status: 200 })
      }
      // /@shogo-ai/<pkg>/<version> -> the immutable per-version document
      const doc = path.match(/^\/@shogo-ai\/([^/]+)\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\/?$/)
      if (!doc) return new Response('not found', { status: 404 })
      const name = `@shogo-ai/${doc[1]}`
      const spec = packages[name]
      if (!spec || spec.version !== doc[2]) return new Response('{"error":"not found"}', { status: 404 })
      if (elapsed < (spec.docAtMs ?? 0)) return new Response('{"error":"not found"}', { status: 404 })
      return Response.json({
        name,
        version: doc[2],
        dist: { tarball: `${url.origin}/@shogo-ai/${doc[1]}/-/${doc[1]}-${doc[2]}.tgz` },
        ...(spec.deps ? { dependencies: spec.deps } : {}),
      })
    },
  })
  servers.push(server)
  return { port: Number(server.port), hits }
}

const runtimeTemplate = (deps: Record<string, string>) =>
  `${JSON.stringify({ name: 'runtime-template', dependencies: deps }, null, 2)}\n`

/** The seven packages publish-sdk.yml publishes from one tag, at one version. */
function releasePackages(overrides: Record<string, Partial<PackageSpec>> = {}): Record<string, PackageSpec> {
  const sdk = {
    version: '2.7.0',
    deps: { '@shogo-ai/core': '2.7.0', '@shogo-ai/cli': '2.7.0', '@shogo-ai/agent': '2.7.0', '@shogo-ai/voice': '2.7.0' },
  }
  const base: Record<string, PackageSpec> = {
    '@shogo-ai/sdk': sdk,
    '@shogo-ai/core': { version: '2.7.0' },
    '@shogo-ai/cli': { version: '2.7.0' },
    '@shogo-ai/agent': { version: '2.7.0' },
    '@shogo-ai/voice': { version: '2.7.0' },
  }
  for (const [name, spec] of Object.entries(overrides)) base[name] = { ...base[name], ...spec }
  return base
}

describe('SHO-647 acceptance: the pin probe only accepts an installable version', () => {
  // -------------------------------------------------------------------------
  // 1. The v2.7.0 timeline, end to end through the CLI.
  // -------------------------------------------------------------------------
  test('the build waits for the tarball and the dependent packages, then pins the release exactly', async () => {
    // Exactly the reported shape: every version document is live almost at
    // once, the tarballs and the @shogo-ai/* packages land ~0.6–0.9s later.
    const { port, hits } = startRegistry(
      releasePackages({
        '@shogo-ai/sdk': { docAtMs: 0, tarballAtMs: 900 },
        '@shogo-ai/core': { docAtMs: 200, tarballAtMs: 700 },
        '@shogo-ai/cli': { docAtMs: 200, tarballAtMs: 700 },
        '@shogo-ai/agent': { docAtMs: 200, tarballAtMs: 700 },
        '@shogo-ai/voice': { docAtMs: 200, tarballAtMs: 700 },
      }),
    )
    const dir = tmpDir({ 'package.json': runtimeTemplate({ '@shogo-ai/sdk': 'workspace:*', hono: '^4.0.0' }) })

    const { code, out } = await spawnAndRead(BUN, ['run', CLI, 'package.json', '--pin-version', '2.7.0'], {
      npm_config_registry: `http://127.0.0.1:${port}`,
      SHOGO_SDK_WAIT_TIMEOUT_MS: '20000',
      SHOGO_SDK_WAIT_POLL_MS: '100',
    }, dir)

    expect(code).toBe(0)
    const deps = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).dependencies
    expect(deps['@shogo-ai/sdk']).toBe('2.7.0')
    expect(deps.hono).toBe('^4.0.0')
    // It did NOT fire on the first 200 from the version document (which is what
    // made v2.7.0 build against a tarball that was not there yet): the probe
    // came back more than once, and the wait log named the tarball.
    expect(hits.filter((h) => h === '/@shogo-ai/sdk/2.7.0').length).toBeGreaterThan(1)
    expect(out).toContain('tarball 404')
  }, 30_000)

  // -------------------------------------------------------------------------
  // 2. A dependent package that never becomes installable fails the build.
  // -------------------------------------------------------------------------
  test('an SDK dependency whose tarball never lands fails the pin, naming it', async () => {
    const { port } = startRegistry(
      releasePackages({
        // SDK itself installable; this is the `@shogo-ai/voice@2.7.0` half of
        // the v2.7.0 report — the smoke check went red on exactly this.
        '@shogo-ai/voice': { docAtMs: 0, tarballAtMs: 10_000_000 },
        '@shogo-ai/core': { docAtMs: 0, tarballAtMs: 0 },
        '@shogo-ai/cli': { docAtMs: 0, tarballAtMs: 0 },
        '@shogo-ai/agent': { docAtMs: 0, tarballAtMs: 0 },
      }),
    )
    const dir = tmpDir({ 'package.json': runtimeTemplate({ '@shogo-ai/sdk': 'workspace:*' }) })
    const before = readFileSync(join(dir, 'package.json'), 'utf8')

    const { code, out } = await spawnAndRead(BUN, ['run', CLI, 'package.json', '--pin-version', '2.7.0'], {
      npm_config_registry: `http://127.0.0.1:${port}`,
      SHOGO_SDK_WAIT_TIMEOUT_MS: '800',
      SHOGO_SDK_WAIT_POLL_MS: '100',
    }, dir)

    expect(code).not.toBe(0)
    expect(out).toContain('@shogo-ai/voice@2.7.0')
    // No silent partial pin: the manifest is untouched, so an image can never be
    // built from a package set npm cannot install.
    expect(readFileSync(join(dir, 'package.json'), 'utf8')).toBe(before)
  }, 30_000)

  test('a version document with no downloadable tarball is not ready', async () => {
    const { port } = startRegistry({
      '@shogo-ai/sdk': { version: '2.7.0', docAtMs: 0, tarballAtMs: 10_000_000 },
    })
    const dir = tmpDir({ 'package.json': runtimeTemplate({ '@shogo-ai/sdk': 'workspace:*' }) })

    const { code, out } = await spawnAndRead(BUN, ['run', CLI, 'package.json', '--pin-version', '2.7.0'], {
      npm_config_registry: `http://127.0.0.1:${port}`,
      SHOGO_SDK_WAIT_TIMEOUT_MS: '600',
      SHOGO_SDK_WAIT_POLL_MS: '100',
    }, dir)

    expect(code).not.toBe(0)
    expect(out).toContain('@shogo-ai/sdk@2.7.0 tarball 404')
  }, 30_000)
})

// ---------------------------------------------------------------------------
// The deploy side of the race: no job that pins the release SDK may start while
// the tag's own Publish SDK run is unfinished.
// ---------------------------------------------------------------------------

const RUN_URL = 'https://github.com/shogo-labs/shogo-ai/actions/runs/46460534983'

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

interface GateHarness {
  dir: string
  /** Successive `gh api` answers; the last one repeats. */
  respond: (answers: string[]) => void
  calls: number
}

function gateHarness(): GateHarness {
  const dir = tmpDir()
  const bin = join(dir, 'bin')
  mkdirSync(bin, { recursive: true })
  const gh = join(bin, 'gh')
  writeFileSync(
    gh,
    [
      '#!/usr/bin/env bash',
      'set -uo pipefail',
      'n=$(( $(cat "$FAKE_GH_COUNT" 2>/dev/null || echo 0) + 1 ))',
      'echo "$n" > "$FAKE_GH_COUNT"',
      'echo "$*" >> "$FAKE_GH_CALLS"',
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
    get calls() {
      const file = join(dir, 'calls')
      return existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length : 0
    },
  }
}

async function runGate(h: GateHarness, extraEnv: Record<string, string> = {}, tag = 'v2.7.0') {
  writeFileSync(join(h.dir, 'summary.md'), '')
  return spawnAndRead('bash', [GATE, tag, 'abc123def456'], {
    PATH: `${join(h.dir, 'bin')}:${process.env.PATH}`,
    FAKE_GH_DIR: h.dir,
    FAKE_GH_COUNT: join(h.dir, 'count'),
    FAKE_GH_CALLS: join(h.dir, 'calls'),
    GITHUB_REPOSITORY: 'shogo-labs/shogo-ai',
    GITHUB_STEP_SUMMARY: join(h.dir, 'summary.md'),
    PUBLISH_WAIT_POLL_SECONDS: '0',
    PUBLISH_WAIT_FIND_SECONDS: '3',
    ...extraEnv,
  }, h.dir)
}

describe('SHO-647 acceptance: the deploy gate holds the release build for Publish SDK', () => {
  test('the v2.7.0 race: pipeline runs while the publish is still uploading, and only then passes', async () => {
    const h = gateHarness()
    h.respond([
      runsJson([{ status: 'in_progress' }]),
      runsJson([{ status: 'in_progress' }]),
      runsJson([{ status: 'completed', conclusion: 'success' }]),
    ])

    const { code, out } = await runGate(h)

    expect(code).toBe(0)
    // Three polls: it did not accept an unfinished run as "published".
    expect(h.calls).toBe(3)
    expect(out).toContain('finished successfully')
  })

  test('a publish that never finishes is red, so nothing pins an SDK that is still uploading', async () => {
    const h = gateHarness()
    h.respond([runsJson([{ status: 'in_progress' }])])

    const { code, out } = await runGate(h, { PUBLISH_WAIT_TIMEOUT_SECONDS: '1' })

    expect(code).toBe(1)
    expect(out).toContain("still 'in_progress'")
    expect(out).toContain(RUN_URL)
  })

  test('a red publish names the run and the fix: re-run publish first, then the deploy', async () => {
    const h = gateHarness()
    h.respond([runsJson([{ status: 'completed', conclusion: 'failure' }])])

    const { code, out } = await runGate(h)

    expect(code).toBe(1)
    expect(out).toContain('::error::')
    expect(out).toContain(RUN_URL)
    expect(out).toContain("Re-run publish-sdk.yml's failed job for v2.7.0, then re-run this deploy's failed jobs")
  })

  test('a re-run attempt that comes back green lets the deploy through', async () => {
    const h = gateHarness()
    h.respond([
      runsJson([{ status: 'in_progress' }]),
      // The failed job was re-run: same run id, now successful.
      runsJson([{ status: 'completed', conclusion: 'success' }]),
    ])

    const { code } = await runGate(h)
    expect(code).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// The wiring: which jobs wait, and what stays exactly as it was on a main push.
// ---------------------------------------------------------------------------

describe('SHO-647 acceptance: the workflow graph can no longer run the race', () => {
  const deploy = parseYaml(readFileSync(join(REPO_ROOT, '.github', 'workflows', 'deploy.yml'), 'utf8')) as any
  const multiarch = parseYaml(readFileSync(join(REPO_ROOT, '.github', 'workflows', 'runtime-multiarch.yml'), 'utf8')) as any

  const needsOf = (job: any): string[] => {
    const needs = job?.needs
    if (!needs) return []
    return Array.isArray(needs) ? needs : [needs]
  }
  const mentionsPin = (job: any) => JSON.stringify(job ?? {}).includes('SHOGO_SDK_PIN_VERSION')

  test('every deploy job that pins the release SDK needs the gate, parsed from the YAML', () => {
    const pinning = Object.entries<any>(deploy.jobs)
      .filter(([, job]) => mentionsPin(job))
      .map(([name]) => name)
      .sort()

    // Derived from the file, not a fixed list: a new pinned-image job that
    // forgets the gate is the v2.7.0 race again.
    expect(pinning).toEqual(['build-workspace-deps', 'rebuild-release-runtime'])
    for (const name of pinning) {
      const job = deploy.jobs[name]
      expect(needsOf(job)).toContain('wait-for-sdk-publish')
      expect(job.if).toContain("needs.wait-for-sdk-publish.result == 'success'")
      expect(job.if).toContain("needs.wait-for-sdk-publish.result == 'skipped'")
      // Without always() GitHub skips the job when a need is skipped, which
      // would silently drop every main/staging build.
      expect(job.if).toContain('always()')
    }
  })

  test('a job that opts out of success() still guards the config it reads', () => {
    // `always()` exists here only because a skipped gate must not skip the
    // build — it also turns off the implicit `success()`, so each job has to
    // re-state the needs it actually depends on. Without this a failed
    // resolve-config no longer skips the job: it runs with an empty
    // `environment:` and an empty OCIR registry, which is a behaviour change
    // on every main push (and a much noisier failure).
    for (const name of ['build-workspace-deps', 'rebuild-release-runtime']) {
      expect(deploy.jobs[name].if).toContain('always()')
      expect(deploy.jobs[name].if).toContain("needs.resolve-config.result == 'success'")
      expect(deploy.jobs[name].if).toContain("needs.detect-changes.result == 'success'")
    }
  })

  test('the gate job only runs for a release tag, and can read Actions', () => {
    const gate = deploy.jobs['wait-for-sdk-publish']
    expect(gate).toBeDefined()
    expect(needsOf(gate)).toEqual(expect.arrayContaining(['resolve-config', 'detect-changes']))
    expect(gate.if).toContain("needs.detect-changes.outputs.release_sdk_pin != ''")
    expect(gate.if).toContain("needs.resolve-config.outputs.dry_run != 'true'")
    expect(gate.permissions?.actions).toBe('read')
    expect(gate['timeout-minutes']).toBeGreaterThanOrEqual(45)
    expect(JSON.stringify(gate.steps)).toContain('.github/scripts/wait-for-sdk-publish.sh')
  })

  test('runtime-multiarch gates its tag build on the same publish run, and only on a tag', () => {
    const gate = multiarch.jobs['wait-for-sdk-publish']
    expect(gate).toBeDefined()
    expect(gate.if).toBe("github.ref_type == 'tag'")
    expect(JSON.stringify(gate.steps)).toContain('.github/scripts/wait-for-sdk-publish.sh')

    const build = multiarch.jobs.build
    expect(needsOf(build)).toContain('wait-for-sdk-publish')
    expect(build.if).toContain("needs.wait-for-sdk-publish.result == 'success'")
    expect(build.if).toContain("needs.wait-for-sdk-publish.result == 'skipped'")
    // Opting out of success() so a skipped need is fine, but still honouring
    // `concurrency: cancel-in-progress` — `always()` would start the big arm
    // builds for a run that was superseded.
    expect(build.if).toContain('!cancelled()')
    expect(build.if).not.toContain('always()')
  })

  test('a main push is unchanged: the gate is skipped and the builds still run', () => {
    // The gate's own `if` is the thing that turns it off when there is no pin —
    // staging/main has release_sdk_pin == '', so it is skipped, and the two
    // jobs above accept `skipped`.
    const gate = deploy.jobs['wait-for-sdk-publish']
    expect(gate.if).not.toContain("needs.detect-changes.outputs.has_changes == 'true'")
    for (const name of ['build-workspace-deps', 'rebuild-release-runtime']) {
      expect(deploy.jobs[name].if).toContain("needs.wait-for-sdk-publish.result == 'skipped'")
    }
  })
})
