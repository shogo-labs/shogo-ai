// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * Release-pin wiring (SHO-522).
 *
 * The v2.6.1 image was built while `publish-sdk` was still uploading, so it
 * pinned `^2.6.0`; because the pin was a caret range, pods installing from it
 * resolved 2.6.1 — the release that shipped without `bin/bucket-cli.mjs`.
 *
 * These assertions pin the three things that keep that from recurring:
 *   1. every release-path writer pins an exact `X.Y.Z` (a range is re-resolved
 *      on install) — while a source checkout keeps its own `^X.Y.Z` line, whose
 *      bare version is unpublished and whose `latest` is a different major,
 *   2. a release-tag image build pins the tag's own SDK and fails if npm never
 *      serves it (never falling back to `latest`), and
 *   3. the publish smoke check waits for the exact version instead of hammering
 *      `npm install` into an ETARGET red.
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const ROOT = join(import.meta.dir, '../..')
const read = (...parts: string[]) => readFileSync(join(ROOT, ...parts), 'utf-8')

describe('release SDK pin wiring (SHO-522)', () => {
  test('the workspace-deps image takes SHOGO_SDK_PIN_VERSION and asserts the pin', () => {
    const dockerfile = read('docker', 'workspace-deps', 'Dockerfile')
    expect(dockerfile).toContain('ARG SHOGO_SDK_PIN_VERSION')
    expect(dockerfile).toContain('export SHOGO_SDK_PIN_VERSION="${SHOGO_SDK_PIN_VERSION}"')
    // In-build assertion: exact pin, and equal to the release's version when
    // the build was told one.
    expect(dockerfile).toContain('pin must be an exact X.Y.Z')
    expect(dockerfile).toContain('was told to pin the release SDK')
  })

  test('runtime-multiarch passes the tag version on a tag and stamps it as a label', () => {
    const wf = read('.github', 'workflows', 'runtime-multiarch.yml')
    expect(wf).toContain('SHOGO_SDK_PIN_VERSION=${{ github.ref_type == \'tag\' && steps.sdk.outputs.pin || \'\' }}')
    expect(wf).toContain('org.opencontainers.image.sdk-pin=')
    // A tag build also publishes a tag no main-push build can overwrite.
    expect(wf).toContain('release-multiarch-${SHA}')
    expect(wf).toContain('release-docker-multiarch-${SHA}')
  })

  test('the tag smoke test may read the GHCR package it just published', () => {
    // The workflow default is `contents: read`, and `publish` overrides it to
    // `packages: write` — but `smoke` inherits the default, so its GITHUB_TOKEN
    // login cannot pull the (private) package. Every tag failed here with
    // "could not be pulled" (v2.6.3, v2.6.4) while the manifest itself was
    // published and verified.
    const wf = read('.github', 'workflows', 'runtime-multiarch.yml')
    const smokeStart = wf.indexOf('\n  smoke:')
    expect(smokeStart).toBeGreaterThan(-1)
    const smokeBlock = wf.slice(smokeStart, wf.indexOf('\n  docker-class:', smokeStart))
    expect(smokeBlock).toContain('packages: read')
  })

  test('deploy.yml rebuilds the runtime chain for the release pin instead of promoting it', () => {
    const wf = read('.github', 'workflows', 'deploy.yml')
    expect(wf).toContain('rebuild-release-runtime:')
    expect(wf).toContain("needs.detect-changes.outputs.release_sdk_pin != ''")
    expect(wf).toContain('SHOGO_SDK_PIN_VERSION=${{ needs.detect-changes.outputs.release_sdk_pin }}')
    // The promoted runtime would overwrite the tag-pinned one.
    expect(wf).toContain('REPOS="shogo-api shogo-web shogo-docs"')
    // The acceptance check reads the pin out of the image.
    expect(wf).toContain('docker run --rm --entrypoint cat "$RUNTIME_IMAGE"')
    expect(wf).toContain('/app/templates/runtime-template/package.json')
    // A failed rebuild must stop the deploy, not silently promote a stale image.
    expect(wf).toContain("(needs.rebuild-release-runtime.result == 'success' || needs.rebuild-release-runtime.result == 'skipped')")
    // The runtime build is FROM shogo-runtime-base:<base_tag>, which only
    // build-base-image pushes — in parallel, the pull races a tag that does not
    // exist yet and the release fails on a missing base.
    const rebuild = wf.slice(wf.indexOf('rebuild-release-runtime:'))
    expect(rebuild.slice(0, rebuild.indexOf('steps:'))).toContain(
      'needs: [resolve-config, detect-changes, build-base-image, wait-for-sdk-publish]',
    )
    expect(rebuild.slice(0, rebuild.indexOf('steps:'))).toContain(
      "(needs.build-base-image.result == 'success' || needs.build-base-image.result == 'skipped')",
    )
  })

  test('the metal promotion is told the release pin', () => {
    const wf = read('.github', 'workflows', 'deploy.yml')
    expect(wf).toContain('SDK_PIN: ${{ needs.detect-changes.outputs.release_sdk_pin }}')
    const script = read('.github', 'scripts', 'promote-metal-runtime-image.sh')
    expect(script).toContain('release-multiarch-${SHA}')
    expect(script).toContain('org.opencontainers.image.sdk-pin')
  })

  test('publish-sdk waits for the exact version before the smoke install', () => {
    const wf = read('.github', 'workflows', 'publish-sdk.yml')
    const wait = wf.indexOf('Wait until npm serves every published version')
    const smoke = wf.indexOf('Smoke check published packages')
    expect(wait).toBeGreaterThan(-1)
    expect(smoke).toBeGreaterThan(wait)
    expect(wf).toContain('--wait-for "@shogo-ai/$pkg@$VERSION"')
    // The stale cache was half the ETARGET story.
    expect(wf).toContain('--cache "$DIR/.npm-cache"')
  })

  test('every release-path writer pins an exact @shogo-ai/sdk, never a range', () => {
    // Release paths: the materializer that stamps a template, and the branches
    // of the runtime writers that read a *materialized* template's own pin.
    // A range there is re-resolved against npm on install, which is how a
    // broken release reached an image that had only pinned `^2.6.0`.
    const materialize = read('scripts', 'materialize-runtime-template.ts')
    expect(materialize).toContain('deps[name] = version')
    expect(materialize).not.toContain('deps[name] = `^')

    const runtime = read('packages', 'agent-runtime', 'src', 'workspace-defaults.ts')
    // The materialized-template branches write the bare version.
    expect(runtime).toContain("templateSdkRange = m[1]")
    expect(runtime).toContain("pin = typeof range === 'string' ? range.match(/(\\d+\\.\\d+\\.\\d+)/)?.[1] : undefined")
    expect(runtime).toContain('templateSdkPin = m[1]')
  })

  test('a source checkout keeps its own caret range — never the bare placeholder, never latest', () => {
    // The `workspace:*` sentinel means a source checkout, whose
    // `packages/<pkg>/package.json` version is a development placeholder the
    // release never publishes (v2.6.1's tree still said 1.7.0): pinning it bare
    // fails `bun install` with ETARGET. `latest` is the other failure mode — it
    // jumps a major, and 2.6.1's published tarball omits `bin/bucket-cli.mjs`,
    // so every `shogo generate` in a seeded project died and E2E went red
    // (chat-resume-on-send, run 45113235623). The checkout's own line, as a
    // range, is the one shape that installs.
    const runtime = read('packages', 'agent-runtime', 'src', 'workspace-defaults.ts')
    expect(runtime).toContain("templateSdkRange = `^${repoSdkPkg.version}`")
    expect(runtime).toContain('pin = `^${repoSdkVersion}`')
    expect(runtime).toContain('templateSdkPin = `^${repoSdkPkg.version}`')
    expect(runtime).not.toContain("templateSdkRange = 'latest'")
    expect(runtime).not.toContain("?? 'latest'")

    // apps/api seeds a project from the same checkout: caret on its in-repo
    // version, `latest` only when there is no in-repo package at all.
    const manager = read('apps', 'api', 'src', 'lib', 'runtime', 'manager.ts')
    expect(manager).toContain('deps[name] = `^${version}`')
    expect(manager).toContain('resolveInRepoPackageVersion')
  })
})

/**
 * The jobs of a workflow, by name. A job key is the only key indented two
 * spaces, so this splits the file on those and keeps each block whole.
 */
function workflowJobs(file: string): Record<string, string> {
  const jobs: Record<string, string> = {}
  const lines = file.split('\n')
  let current: string | null = null
  for (const line of lines) {
    const start = line.match(/^ {2}([a-zA-Z0-9_-]+):\s*$/)
    if (start) {
      current = start[1]
      jobs[current] = ''
      continue
    }
    if (current && !/^ {0,2}\S/.test(line)) jobs[current] += `${line}\n`
    // A top-level key ends the jobs block.
    if (/^\S/.test(line)) current = null
  }
  return jobs
}

/** The part of a job before its `steps:` — needs, if, env. */
function jobHead(block: string): string {
  const at = block.indexOf('\n    steps:')
  return at === -1 ? block : block.slice(0, at)
}

describe('a release deploy waits for its own SDK publish (SHO-647)', () => {
  const deploy = read('.github', 'workflows', 'deploy.yml')
  const multiarch = read('.github', 'workflows', 'runtime-multiarch.yml')

  test('deploy.yml has a gate job that only runs for a release pin', () => {
    const jobs = workflowJobs(deploy)
    expect(Object.keys(jobs)).toContain('wait-for-sdk-publish')
    const gate = jobHead(jobs['wait-for-sdk-publish'])
    expect(gate).toContain("needs.detect-changes.outputs.release_sdk_pin != ''")
    expect(gate).toContain("needs.resolve-config.outputs.dry_run != 'true'")
    // Reading the publish run needs the Actions API.
    expect(gate).toContain('actions: read')
    expect(jobs['wait-for-sdk-publish']).toContain('.github/scripts/wait-for-sdk-publish.sh')
  })

  test('every deploy job that pins the release SDK needs the gate and accepts `skipped`', () => {
    // Derived from the file, not a list: a new pinned-image job that forgets
    // the gate is exactly the v2.7.0 race again.
    const jobs = workflowJobs(deploy)
    const pinning = Object.entries(jobs)
      .filter(([, block]) => block.includes('SHOGO_SDK_PIN_VERSION'))
      .map(([name]) => name)
    expect(pinning.sort()).toEqual(['build-workspace-deps', 'rebuild-release-runtime'])

    for (const name of pinning) {
      const head = jobHead(jobs[name])
      expect(head).toContain('wait-for-sdk-publish]')
      expect(head).toContain(
        "(needs.wait-for-sdk-publish.result == 'success' || needs.wait-for-sdk-publish.result == 'skipped')",
      )
    }
  })

  test('a main push keeps the same staging graph: the gate is skipped, the builds still run', () => {
    const jobs = workflowJobs(deploy)
    for (const name of ['build-workspace-deps', 'rebuild-release-runtime']) {
      // `always()` is what lets the job run when its needs were skipped; without
      // it GitHub skips every job downstream of a skipped dependency.
      expect(jobHead(jobs[name])).toContain('always()')
    }
  })

  test('a job that opts out of success() still guards the config it reads', () => {
    // `always()` replaces the implicit success() gate, so every other need the
    // job reads has to be re-stated. `build-workspace-deps` shipped without them
    // and would have run on a failed resolve-config with an empty
    // `environment:` and ocir_registry (SHO-647 QA) — the same shape
    // rebuild-release-runtime already had.
    const jobs = workflowJobs(deploy)
    for (const name of ['build-workspace-deps', 'rebuild-release-runtime']) {
      const head = jobHead(jobs[name])
      expect(head).toContain('always()')
      expect(head).toContain("needs.resolve-config.result == 'success'")
      expect(head).toContain("needs.detect-changes.result == 'success'")
    }
  })

  test('runtime-multiarch never starts a build on a cancelled run', () => {
    // `concurrency: cancel-in-progress` cancels superseded runs; `always()`
    // would ignore that and start the big arm-runners build anyway.
    const build = jobHead(workflowJobs(multiarch).build)
    expect(build).toContain('!cancelled()')
    expect(build).not.toContain('always()')
  })

  test('runtime-multiarch gates its tag build on the same publish run', () => {
    const jobs = workflowJobs(multiarch)
    expect(Object.keys(jobs)).toContain('wait-for-sdk-publish')
    expect(jobHead(jobs['wait-for-sdk-publish'])).toContain("github.ref_type == 'tag'")
    expect(jobs['wait-for-sdk-publish']).toContain('.github/scripts/wait-for-sdk-publish.sh')

    const build = jobHead(jobs.build)
    expect(build).toContain('wait-for-sdk-publish')
    expect(build).toContain(
      "(needs.wait-for-sdk-publish.result == 'success' || needs.wait-for-sdk-publish.result == 'skipped')",
    )
    // And the tag's workspace-deps build is still the pinned one.
    expect(jobs.build).toContain("SHOGO_SDK_PIN_VERSION=${{ github.ref_type == 'tag' && steps.sdk.outputs.pin || '' }}")
  })
})
