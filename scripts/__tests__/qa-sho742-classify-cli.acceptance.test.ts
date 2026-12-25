// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
/**
 * QA acceptance for SHO-742 §A — the classifier as the workflow job runs it.
 *
 * `scripts/__tests__/e2e-classification.test.ts` calls `classifyE2eRun` with
 * in-memory objects. The job does not: it writes the probe and Playwright
 * artifacts to disk, runs `bun scripts/e2e-classify.ts --report … --before …
 * --after …`, and gates on `steps.classify.outputs.platform`. That whole path —
 * file → readProbe/readReport → classifyE2eRun → $GITHUB_OUTPUT — is what this
 * file exercises, in a real subprocess, against the artifact shapes run
 * 51739289748 and run 51747812929 actually produced.
 *
 * Acceptance criteria covered:
 *   1. sign-up/agent-turn timeouts + a probe with `anthropic: 401` →
 *      `classification=environment`, annotation naming the provider,
 *      `platform=true`.
 *   2. the same report with every provider ok and the PVC rule allowed →
 *      `classification=product`, `platform=false`.
 */

import { describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const REPO_ROOT = join(import.meta.dir, '..', '..')

/** A Playwright JSON report carrying the two failure shapes the staging run had. */
const REPORT_DEAD_KEY = JSON.stringify({
  suites: [
    {
      title: 'staging',
      file: 'staging/agent-localhost-publish.test.ts',
      specs: [
        {
          title: 'publishes and serves the app',
          ok: false,
          tests: [
            {
              status: 'unexpected',
              results: [
                {
                  status: 'failed',
                  error: {
                    message:
                      "locator.click: Timeout 15000ms exceeded.\nwaiting for getByRole('tab', { name: 'Sign Up' })",
                  },
                },
              ],
            },
          ],
        },
      ],
      suites: [
        {
          title: 'chat',
          file: 'staging/chat-long-turn.test.ts',
          specs: [
            {
              title: 'streams a long turn',
              ok: false,
              tests: [
                {
                  status: 'unexpected',
                  results: [
                    {
                      status: 'failed',
                      error: { message: 'TimeoutError: waitForAgentResponse: timed out after 240000ms' },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
})

const REPORT_ASSERTION = JSON.stringify({
  suites: [
    {
      title: 'staging',
      file: 'staging/workspace-switch.test.ts',
      specs: [
        {
          title: 'keeps the selected workspace',
          ok: false,
          tests: [
            {
              status: 'unexpected',
              results: [
                {
                  status: 'failed',
                  error: { message: 'expect(received).toBe(expected)\n\nExpected: "Team"\nReceived: "Personal"' },
                },
              ],
            },
          ],
        },
      ],
    },
  ],
})

/** What `probe-staging-capacity.sh` writes once the provider + PVC probes ran. */
function probe(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    diskOk: true,
    diskReason: '',
    warmPoolOk: true,
    warmPoolReason: '',
    studioRevisionOk: true,
    studioRevisionReason: '',
    healthOk: true,
    healthReason: '',
    providers: [
      { provider: 'anthropic', configured: true, checked: true, ok: true, status: 200 },
      { provider: 'openai', configured: true, checked: true, ok: true, status: 200 },
      { provider: 'google', configured: false, checked: false, ok: false },
    ],
    pvcDeleteOk: true,
    pvcDeleteReason: '',
    ...over,
  })
}

const DEAD_ANTHROPIC = probe({
  providers: [
    { provider: 'anthropic', configured: true, checked: true, ok: false, status: 401 },
    { provider: 'openai', configured: true, checked: true, ok: true, status: 200 },
    { provider: 'google', configured: false, checked: false, ok: false },
  ],
})

/** The exact breach run 51747812929 was classified on. */
const PVC_FORBIDDEN = probe({
  pvcDeleteOk: false,
  pvcDeleteReason:
    'api-service-account may not delete persistentvolumeclaims in shogo-staging-workspaces ' +
    '(kubectl auth can-i: no) — every teardown leaves its legacy PVC behind',
})

interface CliRun {
  stdout: string
  stderr: string
  status: number | null
  outputs: Record<string, string>
  summary: string
}

/** Run the classifier the way the `E2E attribution` job does. */
function runClassifier(args: {
  report: string
  before?: string
  after?: string
  outcome?: string
  previous?: string
}): CliRun {
  const dir = mkdtempSync(join(tmpdir(), 'sho742-'))
  const write = (name: string, body: string) => {
    const path = join(dir, name)
    writeFileSync(path, body)
    return path
  }

  const report = write('e2e-report.json', args.report)
  const argv = [
    'scripts/e2e-classify.ts',
    '--report',
    report,
    '--outcome',
    args.outcome ?? 'failure',
  ]
  if (args.before) argv.push('--before', write('probe-before.json', args.before))
  if (args.after) argv.push('--after', write('probe-after.json', args.after))
  if (args.previous !== undefined) argv.push('--previous', args.previous)

  const outputPath = join(dir, 'github-output')
  const summaryPath = join(dir, 'github-summary')
  writeFileSync(outputPath, '')
  writeFileSync(summaryPath, '')

  const proc = spawnSync('bun', argv, {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_OUTPUT: outputPath,
      GITHUB_STEP_SUMMARY: summaryPath,
      // The classifier must not read a developer's real artifacts.
      GITHUB_ACTIONS: '',
    },
  })

  const outputs: Record<string, string> = {}
  for (const line of readFileSync(outputPath, 'utf8').split('\n')) {
    const eq = line.indexOf('=')
    if (eq > 0) outputs[line.slice(0, eq)] = line.slice(eq + 1)
  }

  return {
    stdout: proc.stdout ?? '',
    stderr: proc.stderr ?? '',
    status: proc.status,
    outputs,
    summary: readFileSync(summaryPath, 'utf8'),
  }
}

describe('e2e-classify CLI — acceptance criteria 1 and 2', () => {
  it('AC1: a dead provider key on a timeout-shaped run is environment, and names the provider', () => {
    const run = runClassifier({ report: REPORT_DEAD_KEY, before: DEAD_ANTHROPIC, after: DEAD_ANTHROPIC })

    expect(run.stderr).toBe('')
    expect(run.outputs.classification).toBe('environment')
    expect(run.outputs.platform).toBe('true')
    expect(run.outputs.annotation).toStartWith('environment:')
    expect(run.outputs.annotation).toContain('anthropic')
    expect(run.outputs.annotation).toContain('401')
    // The job files the platform issue from this text; it has to say what broke.
    expect(run.summary).toContain('platform defect')
    expect(run.stdout).toContain('::warning::environment:')
  })

  it('AC2: an assertion with every provider accepted and the PVC rule allowed stays product', () => {
    const run = runClassifier({ report: REPORT_ASSERTION, before: probe(), after: probe() })

    expect(run.outputs.classification).toBe('product')
    expect(run.outputs.platform).toBe('false')
    expect(run.outputs.annotation).toBe('product: 1 spec')
    expect(run.summary).toContain('Product failures:')
    expect(run.stdout).not.toContain('::warning::')
  })

  it('attributes the PVC RBAC gap the staging run actually hit, from a real probe file', () => {
    const run = runClassifier({ report: REPORT_DEAD_KEY, before: PVC_FORBIDDEN, after: probe() })

    expect(run.outputs.classification).toBe('environment')
    expect(run.outputs.platform).toBe('true')
    expect(run.outputs.annotation).toContain('persistentvolumeclaims')
    expect(run.outputs.annotation).toContain('api-service-account')
  })

  it('a probe that could not ask (no provider/PVC keys) is unknown, never healthy', () => {
    // An artifact from before this change — the shape a stale download gives.
    const legacy = JSON.stringify({
      diskOk: true,
      warmPoolOk: true,
      studioRevisionOk: true,
      healthOk: true,
    })
    const run = runClassifier({ report: REPORT_ASSERTION, before: legacy, after: legacy })

    // Nothing invented either way: the assertion is still the product's.
    expect(run.outputs.classification).toBe('product')
    expect(run.outputs.platform).toBe('false')
  })

  // QA round 1 found the ambient signals deciding `kind` on their own, which made
  // `product:` unreachable on staging (where §B never grants PVC delete). The
  // overlap rule is pinned here at the CLI level, from a real probe file.
  it('an assertion stays product while the platform carries a permanent fault', () => {
    const run = runClassifier({ report: REPORT_ASSERTION, before: PVC_FORBIDDEN, after: PVC_FORBIDDEN })

    expect(run.outputs.classification).toBe('product')
    expect(run.outputs.platform).toBe('false')
    expect(run.outputs.annotation).toBe('product: 1 spec')
    // The spec a human has to look at is still named.
    expect(run.summary).toContain('staging/workspace-switch.test.ts › keeps the selected workspace')
    // And the standing fault is recorded, not hidden.
    expect(run.summary).toContain('recorded, but it does not explain an assertion')
  })

  it('a mixed report is environment, and the assertion that came along is named', () => {
    const mixed = JSON.stringify({
      suites: [
        {
          title: 'staging',
          file: 'staging/agent-localhost-publish.test.ts',
          specs: [
            {
              title: 'publishes and serves the app',
              ok: false,
              tests: [
                {
                  status: 'unexpected',
                  results: [
                    {
                      status: 'failed',
                      // The dominant real shape: an action timeout, not a bare duration.
                      error: {
                        message:
                          "locator.click: Timeout 15000ms exceeded.\nwaiting for getByRole('tab', { name: 'Sign Up' })",
                      },
                    },
                  ],
                },
              ],
            },
          ],
          suites: [
            {
              title: 'workspace',
              file: 'staging/workspace-switch.test.ts',
              specs: [
                {
                  title: 'keeps the selected workspace',
                  ok: false,
                  tests: [
                    {
                      status: 'unexpected',
                      results: [
                        {
                          status: 'failed',
                          error: { message: 'expect(received).toBe(expected)\nExpected: "Team"\nReceived: "Personal"' },
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    })

    const run = runClassifier({ report: mixed, before: PVC_FORBIDDEN, after: PVC_FORBIDDEN })

    expect(run.outputs.classification).toBe('environment')
    expect(run.outputs.platform).toBe('true')
    expect(run.summary).toContain('also asserted (listed, not attributed)')
    expect(run.summary).toContain('staging/workspace-switch.test.ts › keeps the selected workspace')
  })

  it('a run whose first attempt was environment is still reported degraded', () => {
    const run = runClassifier({ report: REPORT_DEAD_KEY, before: DEAD_ANTHROPIC, after: DEAD_ANTHROPIC, previous: 'environment' })

    expect(run.outputs.degraded).toBe('degraded: first attempt was environment')
    expect(run.summary).toContain('degraded: first attempt was environment')
  })
})
