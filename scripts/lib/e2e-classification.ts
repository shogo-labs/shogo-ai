// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 Shogo Technologies, Inc.
//
// Pure classification helpers for a hosted e2e run (SHO-136).
//
// The critical-path suite fails for two very different reasons:
//
//   * `environment:` — the cluster could not carry the load. A node is out of
//     disk, the warm pool has no Ready ksvc, the api 5xxs, or a request times
//     out. Since SHO-742 it also covers the two faults no capacity check could
//     see: a native provider refusing the key this deployment configured, and
//     the api service account no longer being allowed to delete PVCs. This is a
//     PLATFORM defect: the run has to say so out loud instead of turning "green
//     after a retry" into the accepted steady state.
//
// Those last two are AMBIENT: they are true of every run on that deployment
// until someone changes the platform, so they never decide a classification on
// their own. They explain a red only when at least one failure has the shape
// that fault actually produces (a timeout, a dropped socket, a 5xx). Otherwise a
// staging that is permanently missing PVC delete would make `product:`
// unreachable and file every real assertion as a platform issue — the mirror
// image of the bug this card fixes (QA round 1).
//   * `product:` — the specs failed with an assertion, i.e. the deployed code
//     is wrong and a human needs to look at the diff.
//
// Everything here is a pure function of its inputs so `scripts/__tests__` can
// cover every branch without a cluster or a network call. `scripts/e2e-classify.ts`
// is the thin CI wrapper that feeds it a Playwright JSON report and the two
// capacity probes.

/** One failed spec from a Playwright JSON report. */
export interface FailedSpec {
  file: string
  title: string
  message: string
}

/**
 * One native provider's credential liveness, as the api reported it to the
 * probe. A configured key the provider refuses is a PLATFORM fault: no spec,
 * retry or diff can fix it, and nothing in the capacity checks above can see
 * it (SHO-742 §A).
 */
export interface ProviderProbe {
  provider: string
  /** False when this deployment has no key for the provider — not a fault. */
  configured: boolean
  /** False when the provider has no cheap liveness endpoint we can call. */
  checked: boolean
  /** True when the provider accepted the configured key. */
  ok: boolean
  /** Upstream HTTP status, when the provider answered at all. */
  status?: number
  /** Why the check could not decide (unreachable, timeout). */
  reason?: string
}

/**
 * The capacity assertions the preflight / post-run probes make on the target
 * cluster. `false` means the cluster was already unhealthy at that moment.
 */
export interface CapacityProbe {
  diskOk: boolean
  diskReason?: string
  warmPoolOk: boolean
  warmPoolReason?: string
  studioRevisionOk: boolean
  studioRevisionReason?: string
  healthOk: boolean
  healthReason?: string
  /**
   * Credential liveness per native provider (SHO-742 §A). Absent when the probe
   * could not ask — absent is "unknown", never "healthy".
   */
  providers?: ProviderProbe[]
  /** `false` when the api service account may not delete PVCs on teardown. */
  pvcDeleteOk?: boolean
  pvcDeleteReason?: string
}

/**
 * `unknown` exists because a red run that files no parseable report is not a
 * pass. It is treated exactly like `environment`: annotated, and filed as a
 * platform defect.
 */
export type Classification = 'clean' | 'environment' | 'product' | 'unknown'

export interface ClassifyInput {
  failures: FailedSpec[]
  /** Probe taken immediately before the suite started. */
  before?: CapacityProbe
  /** Probe taken with `if: always()` after the suite finished. */
  after?: CapacityProbe
  /**
   * The Playwright job's result (`success` / `failure` / `cancelled`). Required
   * to tell "nothing failed" from "nothing was reported": the JSON reporter only
   * writes at the end, so a job killed at its 60-minute timeout leaves `failures`
   * empty while the run was in fact red.
   */
  outcome?: string
}

export interface ClassifyResult {
  kind: Classification
  /** `environment: <reason>` / `product: <n> specs` / `''` when clean. */
  annotation: string
  /** Per-check breach descriptions, most useful first. */
  reasons: string[]
  /** Titles of the product failures, for the step summary. */
  productSpecs: string[]
}

const ENVIRONMENT_PATTERNS: RegExp[] = [
  // Playwright's own timeouts, including the `waitForAgentResponse` helper that
  // wraps an agent turn: a saturated api simply never answers in time.
  //
  // The generic form matters as much as the specific ones: the dominant staging
  // shape (6 of the 8 failures on run 51739289748) is an ACTION timeout —
  // `locator.click: Timeout 15000ms exceeded` on the sign-up tab that renders in
  // 2–3 s from a clean browser — and matching only "Test timeout of …" left that
  // shape reading as an assertion, which is part of why those runs said
  // `product:` (SHO-742). Anything that says a wait EXCEEDED its budget is a
  // timeout; a bare duration ("stayed hidden for 500ms") is not.
  /(?:Test )?timeout(?: of)? \d+\s*ms exceeded/i,
  /TimeoutError/i,
  /waitForAgentResponse/i,
  /waiting for (?:locator|selector|function)/i,
  // Connection-level aborts — the browser or the runner never reached the api.
  /net::ERR_/i,
  /ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|EAI_AGAIN/i,
  /\bsocket hang up\b/i,
  /Navigation failed/i,
  // A saturated api answers 5xx instead of taking the write.
  /\b(?:status|HTTP|response(?: code)?)\D{0,24}(5\d\d)\b/i,
  // Bare 5xx codes, but not "500ms" / "5030ms" style durations.
  /\b5\d\d\b(?!\s*ms)/,
  // The runner's browser image is missing its binary or its shared libraries.
  // Playwright reports these at the top level of the report, and they can never
  // be caused by the product under test.
  /Executable (?:doesn't|doesn’t) exist/i,
  /Host system is missing dependencies/i,
]

/** True when an error message looks like the environment failed, not the code. */
export function isEnvironmentFailure(message: string): boolean {
  if (!message) return false
  return ENVIRONMENT_PATTERNS.some((re) => re.test(message))
}

/**
 * The two statuses that mean the provider refused OUR credential or OUR access
 * rather than the caller's request: the deployment's key is dead (401) or the
 * account may not use that model/endpoint (403). Both are unfixable from a
 * diff, so they attribute the run to the platform.
 *
 * Deliberately narrow: a 429 (throttled) or a 5xx from a one-shot liveness call
 * is transient provider weather the retry layers already absorb, and widening
 * this to "any provider hiccup" is how a real product red gets excused.
 */
export function isProviderCredentialRejection(probe: ProviderProbe): boolean {
  return probe.configured && probe.checked && !probe.ok && (probe.status === 401 || probe.status === 403)
}

/**
 * A measurement of the cluster AT THAT MOMENT. Enough on its own: a node out of
 * disk or an api answering 503 explains any failure shape, assertion included.
 */
function breaches(probe: CapacityProbe | undefined): string[] {
  if (!probe) return []
  const out: string[] = []
  if (!probe.diskOk) out.push(probe.diskReason || 'node disk over threshold')
  if (!probe.warmPoolOk) out.push(probe.warmPoolReason || 'warm pool not ready')
  if (!probe.studioRevisionOk) out.push(probe.studioRevisionReason || 'studio spans more than one Ready revision')
  if (!probe.healthOk) out.push(probe.healthReason || 'api health check not 200')
  return out
}

/**
 * Ambient faults: true of every run on this deployment until someone changes
 * the platform, which is why they must never decide a classification on their
 * own. `product:` has to stay reachable while staging is missing PVC delete —
 * §B deliberately never grants that permission, so `pvcDeleteOk` is `false` on
 * staging forever — and while a provider key is dead, which no diff can fix.
 * See `classifyE2eRun` for the overlap rule that lets them explain a red.
 */
function platformSignals(probe: CapacityProbe | undefined): string[] {
  if (!probe) return []
  const out: string[] = []
  for (const provider of probe.providers ?? []) {
    if (isProviderCredentialRejection(provider)) {
      out.push(`${provider.provider} rejected the configured API key (upstream ${provider.status})`)
    }
  }
  if (probe.pvcDeleteOk === false) {
    out.push(probe.pvcDeleteReason || 'the api service account cannot delete persistentvolumeclaims')
  }
  return out
}

/**
 * Decide whether a run's red is the platform or the product.
 *
 * Cluster evidence wins over the shape of the error messages: if a probe
 * caught a capacity breach, the run is `environment:` no matter what the specs
 * said. An ambient platform signal (a dead provider key, a missing PVC-delete
 * rule) is weaker than that: it only explains a red whose failures have the
 * shape that fault produces, so a real assertion is never excused by a
 * deployment that is permanently degraded in some unrelated way.
 */
export function classifyE2eRun(input: ClassifyInput): ClassifyResult {
  const { failures, before, after, outcome } = input

  // Nothing failed and the job succeeded: a green run is never attributed, even
  // if a probe caught the cluster above a threshold on the way past.
  if (failures.length === 0 && (!outcome || outcome === 'success')) {
    return { kind: 'clean', annotation: '', reasons: [], productSpecs: [] }
  }

  const beforeBreaches = breaches(before)
  const afterBreaches = breaches(after)

  if (beforeBreaches.length > 0 || afterBreaches.length > 0) {
    const reasons: string[] = []
    // "platform", not "cluster": since SHO-742 the breaches include a dead
    // provider credential and a missing substrate permission, and an annotation
    // that blames the cluster for those sends readers to the wrong system.
    if (beforeBreaches.length > 0) reasons.push(`started on a degraded platform: ${beforeBreaches.join('; ')}`)
    if (afterBreaches.length > 0) reasons.push(`the platform degraded during the run: ${afterBreaches.join('; ')}`)
    return {
      kind: 'environment',
      annotation: `environment: ${reasons[0]}`,
      reasons,
      productSpecs: [],
    }
  }

  // Deduplicated across the two probes: the same dead key is reported by both,
  // and saying it twice reads like two faults.
  const signals = [...new Set([...platformSignals(before), ...platformSignals(after)])]

  // A measured breach is worth more than "we could not read the report", so this
  // sits after the probe check: red, nothing parseable, cluster verifiably fine.
  if (failures.length === 0) {
    return {
      kind: 'unknown',
      annotation: `unknown: ${outcome ?? 'failure'} with no parseable report`,
      reasons: [
        'the Playwright report was missing, unreadable, or listed no specs',
        ...(signals.length > 0 ? [`the platform also reports: ${signals.join('; ')}`] : []),
      ],
      productSpecs: [],
    }
  }

  const environmentShaped = failures.filter((f) => isEnvironmentFailure(f.message))
  const asserted = failures.filter((f) => !isEnvironmentFailure(f.message))

  // The overlap rule: an ambient fault explains this red only if at least one
  // failure is the shape that fault produces. Without this, `product:` becomes
  // unreachable on any deployment with a permanent platform fault (QA round 1).
  if (environmentShaped.length > 0 && signals.length > 0) {
    return {
      kind: 'environment',
      annotation: `environment: ${signals[0]} — ${environmentShaped.length}/${failures.length} failures environment-shaped`,
      reasons: [
        `the platform is degraded: ${signals.join('; ')}`,
        `${environmentShaped.length}/${failures.length} failures were the shape that fault produces`,
        // Named, not hidden: an environment run lists no product specs, so
        // without this line an assertion that came along for the ride vanishes
        // from the summary.
        ...(asserted.length > 0
          ? [`also asserted (listed, not attributed): ${asserted.map((f) => `${f.file} › ${f.title}`).join(', ')}`]
          : []),
      ],
      productSpecs: [],
    }
  }

  if (environmentShaped.length === failures.length) {
    const timeouts = environmentShaped.filter((f) => /timeout/i.test(f.message)).length
    // "timeout" only when every failure was one; anything else (5xx, a broken
    // browser image, a dropped socket) is environment-shaped but not a timeout.
    const allTimeouts = timeouts === environmentShaped.length
    const shape = allTimeouts ? 'timeout' : 'environment-shaped'
    return {
      kind: 'environment',
      annotation: `environment: ${failures.length} ${shape} failure${failures.length === 1 ? '' : 's'} with a healthy cluster`,
      reasons: [`${failures.length}/${failures.length} failures were ${allTimeouts ? 'timeout-shaped' : 'environment-shaped'}`],
      productSpecs: [],
    }
  }

  const productSpecs = failures.map((f) => `${f.file} › ${f.title}`)
  return {
    kind: 'product',
    annotation: `product: ${failures.length} spec${failures.length === 1 ? '' : 's'}`,
    reasons: [
      `${asserted.length}/${failures.length} failures were assertions`,
      // Recorded so the platform fault is not invisible, but it does not
      // explain an assertion: a spec that read the wrong value is the diff.
      ...(signals.length > 0
        ? [`note: the platform also reports ${signals.join('; ')} — recorded, but it does not explain an assertion`]
        : []),
    ],
    productSpecs,
  }
}

/**
 * A retry is never a clean green: the deploy summary has to keep saying that
 * the first attempt was red and why. `previous` is the classification of that
 * first attempt when it could be read, otherwise `unknown`.
 */
export function degradedRetryNote(previous: string | undefined): string {
  const first = previous && previous !== 'clean' ? previous : 'unknown'
  return `degraded: first attempt was ${first}`
}

interface PlaywrightSpec {
  title?: string
  ok?: boolean
  tests?: { status?: string; results?: { status?: string; error?: { message?: string } }[] }[]
}

interface PlaywrightSuite {
  title?: string
  file?: string
  suites?: PlaywrightSuite[]
  specs?: PlaywrightSpec[]
}

interface PlaywrightReport {
  suites?: PlaywrightSuite[]
  /**
   * Playwright's own top-level failures — globalSetup/globalTeardown, a browser
   * that never launched, a reporter that died. They carry no spec, which is why
   * dropping them made such a run look `clean`.
   */
  errors?: { message?: string; location?: { file?: string } }[]
}

function walkSuites(suites: PlaywrightSuite[] | undefined, file: string, out: FailedSpec[]): void {
  for (const suite of suites ?? []) {
    const currentFile = suite.file ?? file
    for (const spec of suite.specs ?? []) {
      if (spec.ok) continue
      const messages = (spec.tests ?? []).flatMap((test) =>
        (test.results ?? []).map((result) => result.error?.message ?? ''),
      )
      const message = messages.find((m) => m.length > 0) ?? 'failed without an error message'
      out.push({ file: currentFile, title: spec.title ?? '(untitled)', message })
    }
    walkSuites(suite.suites, currentFile, out)
  }
}

/** Flatten a Playwright JSON report down to its failures (skipped ≠ failed). */
export function collectFailedSpecs(report: PlaywrightReport | undefined): FailedSpec[] {
  const out: FailedSpec[] = []
  for (const error of report?.errors ?? []) {
    out.push({
      file: error.location?.file ?? '(report)',
      title: 'top-level error',
      message: error.message ?? 'report-level error without a message',
    })
  }
  walkSuites(report?.suites, '', out)
  return out
}

/**
 * `environment` and `unknown` both mean "the platform could not tell us this
 * run passed", so both must annotate and file a platform issue. Only `clean`
 * and `product` are the product's problem.
 */
export function isPlatformClassification(kind: Classification): boolean {
  return kind === 'environment' || kind === 'unknown'
}
